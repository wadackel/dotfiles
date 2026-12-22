// E2E test harness for agentower.tsx. Spins up an isolated tmux server on a
// PID-suffixed socket so concurrent runs never race. All exported helpers
// target that isolated server only — callers never touch the host tmux.
// `agentower --restore` runs a bare `tmux kill-server`, so its scenarios use a
// second server behind setupInner, whose helpers pin it to one socket.
//
// Scenario skeleton:
//   await setupServer();
//   try {
//     await createClaudePane({ status: "waiting", ... });
//     const agentower = await spawnAgentower();
//     await waitFor(agentower, (o) => o.includes("..."));
//     await sendKey(agentower, "Down");
//     await sendKey(agentower, "Escape");
//     await waitForExit();
//   } finally {
//     await teardown();
//   }

import { spawn } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { run } from "../../agents/lib/proc.ts";
import { sanitizeAnsi } from "./ansi.ts";
import { STATUS_META, USER_LABEL_META, type UserLabel } from "./pane_row.ts";

// ---- Constants ----

const SOCKET = `agentower-e2e-${process.pid}`;
const SESSION = "test";
const AGENTOWER_WINDOW_NAME = "agentower";
const POLL_INTERVAL_MS = 50;

// Per-test-run scratch directory holding compiled stubs used by
// createClaudePane({ liveCommand: true }). One stub per agent (claude,
// opencode, codex, agy) so each pane's `pane_current_command` surfaces the value
// `isLivePaneCommand` expects. Darwin SIP/AMFI blocks executing copies of
// Apple-signed binaries (e.g. /bin/sleep → SIGKILL 137) and symlinks resolve
// to the real basename at execve time, so compiling a 3-line C stub with
// /usr/bin/cc is the one path that reliably makes the kernel's p_comm match
// the binary's basename. The opencode stub uses the 15-char form
// `.opencode-wrapp` so MAXCOMLEN truncation is a no-op.
const LIVE_BIN_DIR = `/tmp/agentower-e2e-bin-${process.pid}`;
const LIVE_BIN_PATHS: Record<string, string> = {
  claude: `${LIVE_BIN_DIR}/.claude-wrapped`,
  opencode: `${LIVE_BIN_DIR}/.opencode-wrapp`,
  "codex": `${LIVE_BIN_DIR}/.codex-wrapped`,
  agy: `${LIVE_BIN_DIR}/agy`,
};
const LIVE_BIN_BASENAMES: Record<string, string> = {
  claude: ".claude-wrapped",
  opencode: ".opencode-wrapp",
  "codex": ".codex-wrapped",
  agy: "agy",
};
// The second argument picks how the stub ends, for the scenarios of `x` / `X`:
// by default it dies on a signal as sleep does; `stubborn` ignores SIGTERM;
// `slow` takes a second over it and `late` seven; `ctrl-c` reads the terminal raw on the
// alternate screen and quits on the second Ctrl+C, leaving both before its
// last half second, as Codex does; it writes each key and signal, and a quit
// nothing cut short, to the file named third.
const LIVE_BIN_SOURCE = `#include <fcntl.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <termios.h>
#include <unistd.h>
static int out = -1;
static void slow(int s) { (void)s; sleep(1); _exit(0); }
static void late(int s) { (void)s; sleep(7); _exit(0); }
static void note(int s) { (void)s; write(out, "SIGNAL\\n", 7); _exit(1); }
int main(int argc, char **argv) {
  const char *mode = argc > 2 ? argv[2] : "";
  if (!strcmp(mode, "stubborn")) signal(SIGTERM, SIG_IGN);
  if (!strcmp(mode, "slow")) signal(SIGTERM, slow);
  if (!strcmp(mode, "late")) signal(SIGTERM, late);
  if (!strcmp(mode, "ctrl-c")) {
    struct termios old, raw;
    char c;
    int seen = 0;
    out = open(argv[3], O_WRONLY | O_CREAT | O_APPEND, 0600);
    signal(SIGTERM, note);
    signal(SIGHUP, note);
    signal(SIGINT, note);
    tcgetattr(0, &old);
    raw = old;
    cfmakeraw(&raw);
    tcsetattr(0, TCSANOW, &raw);
    write(1, "\\033[?1049h", 8);
    write(out, "READY\\n", 6);
    while (seen < 2 && read(0, &c, 1) == 1) {
      if (c == 3) { seen++; write(out, "CTRL-C\\n", 7); }
      else write(out, "KEY\\n", 4);
    }
    usleep(300000);
    write(1, "\\033[?1049l", 8);
    tcsetattr(0, TCSANOW, &old);
    usleep(600000);
    write(out, "QUIT\\n", 5);
    return 0;
  }
  sleep(argc > 1 ? atoi(argv[1]) : 99999);
  return 0;
}
`;
const DEFAULT_TIMEOUT_MS = (() => {
  const raw = process.env.AGENTOWER_E2E_TIMEOUT_MS;
  if (!raw) return 5000;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 5000;
})();

// ---- Types ----

export interface PaneOpts {
  agent?: string;
  status?: "running" | "waiting" | "idle" | "error";
  waitReason?: string;
  prompt?: string;
  currentTool?: string;
  lastTool?: string;
  lastToolError?: string;
  lastEditFile?: string;
  lastActivityAtSec?: number;
  sessionId?: string;
  subagents?: string;
  background?: string;
  backgroundUntilSec?: number;
  cwd?: string;
  // The pane's start directory, so pane_current_path. Defaults to `cwd`: pass
  // it to reproduce an agent whose @pane_cwd moved away from where it started.
  startDir?: string;
  // User-defined session label set via agentower.tsx's `m` keypress, stored
  // in the @pane_user_label tmux pane option. When set (non-empty),
  // Agentower's row-1 display swaps icon/text/color from PaneStatus to the
  // label's meta. Leave unset (or set to "") to test the unlabeled path.
  userLabel?: UserLabel;
  // Session id the user label is bound to, stored in @pane_user_label_session.
  // agentower.tsx writes the pane's current session id alongside the label;
  // Agentower only honors the label when this matches @pane_session_id. Set it
  // different from sessionId to reproduce a stale label left by a closed
  // session, which Agentower must drop.
  userLabelSession?: string;
  // When undefined or true (default), spawn the pane with a live cc
  // placeholder so `pane_current_command` is `.claude-wrapped` — matching
  // Agentower's liveness filter (agentower.tsx:CLAUDE_PANE_COMMANDS).
  // Set to false to reproduce a stale pane whose cc has exited and the
  // shell has taken over (pane_current_command becomes the login shell).
  liveCommand?: boolean;
  // Start the agent from a shell in the pane, as a user does, so the pane
  // outlives it. Without it the stub is the pane's own command.
  shell?: boolean;
  // How the stub ends (LIVE_BIN_SOURCE), with what follows the mode.
  ends?: string;
}

export interface ServerOpts {
  cols?: number;
  rows?: number;
}

// ---- Internal tmux runners ----

// `-f /dev/null` skips loading the user's ~/.config/tmux/tmux.conf on server
// start so the sandbox really is isolated — SKILL.md / CLAUDE.md promise
// "isolated tmux sandbox", and Agentower's assumptions (default remain-on-exit=off,
// no user hooks firing on pane-mode-changed, etc.) must not depend on current
// user config.
const TMUX_PREFIX = ["-f", "/dev/null", "-L", SOCKET] as const;

// `-L` picks the socket, but a command without `-t` still takes its pane from
// TMUX_PANE, and the one a suite started inside tmux inherits names a pane of
// the developer's server: `display-message -c A -p '#{client_tty}'` then
// answered for whichever sandbox pane had that id (S128 read client B's tty).
// Every tmux call and every child of this process inherits the deletion.
delete process.env.TMUX_PANE;
delete process.env.TMUX;

// Run a tmux command against the isolated socket. Non-zero exit throws with
// stderr included (fail-fast; differs from agentower.tsx:tmuxRun which logs and
// continues — tests want hard failures).
async function tmuxRun(args: string[]): Promise<string> {
  const { code, stdout, stderr } = await run("tmux", [
    ...TMUX_PREFIX,
    ...args,
  ]);
  if (code !== 0) {
    const err = stderr.trim();
    throw new Error(`tmux ${args.join(" ")} failed (code ${code}): ${err}`);
  }
  return stdout;
}

function runSilent(cmd: string, args: string[]): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: "ignore" });
    child.on("error", reject);
    child.on("close", (code) => resolve(code));
  });
}

// Best-effort tmux call: ignores exit code and all output. Used for cleanup
// commands like kill-server where "server was already gone" is expected.
async function tmuxRunAllowFail(args: string[]): Promise<void> {
  await runSilent("tmux", [...TMUX_PREFIX, ...args]);
}

// ---- Public API ----

// Expose a raw tmux runner so scenarios can query side-effects directly
// (e.g. display-message -F "#{pane_active}") without re-plumbing the socket.
// Row 1 opens with the marker column, the status or label icon and its word,
// taken from the metadata the renderer draws from. Matching a word anywhere on
// the screen also hits the hint bar ("preview" holds "review") and the preview
// edge, and matching what a row shows breaks whenever the row changes.
const CARD_WORDS = [
  ...Object.values(STATUS_META),
  ...Object.values(USER_LABEL_META),
].map((m) => m.short).filter(Boolean);
const ROW1_RE = new RegExp(`^(?:▌ | {2})\\S (?:${CARD_WORDS.join("|")}) `, "u");

export interface Card {
  // Screen line of row 1.
  index: number;
  row1: string;
  row2: string;
}

// The cards of a popup list, top to bottom. The sidebar's rows
// carry no status word and do not match.
export function listCards(out: string): Card[] {
  const lines = out.split("\n");
  return lines.flatMap((line, i) =>
    ROW1_RE.test(line)
      ? [{ index: i, row1: line, row2: lines[i + 1] ?? "" }]
      : []
  );
}

export async function tmux(args: string[]): Promise<string> {
  return await tmuxRun(args);
}

// Start a fresh isolated tmux server with an empty detached session. Idempotent
// against stale prior servers on the same socket (kill-server first, then
// has-session to confirm the new session actually exists — R3 mitigation).
export async function setupServer(opts: ServerOpts = {}): Promise<void> {
  const cols = String(opts.cols ?? 200);
  const rows = String(opts.rows ?? 50);
  await tmuxRunAllowFail(["kill-server"]);
  await tmuxRun([
    "new-session",
    "-d",
    "-s",
    SESSION,
    "-x",
    cols,
    "-y",
    rows,
  ]);
  await tmuxRun(["has-session", "-t", SESSION]);
  await ensureLiveBin();
}

// Compile per-agent stubs used by liveCommand-mode panes. Idempotent across
// setupServer calls within a single test run: each binary is compiled once
// per process and cached across test cases on the same PID. What an earlier
// process of the same PID left is removed: its stubs may not know an `ends`.
let liveBinCleared = false;
async function ensureLiveBin(): Promise<void> {
  if (!liveBinCleared) {
    await rm(LIVE_BIN_DIR, { recursive: true, force: true });
    liveBinCleared = true;
  }
  const mkdir = await run("mkdir", ["-p", LIVE_BIN_DIR]);
  if (mkdir.code !== 0) {
    const err = mkdir.stderr.trim();
    throw new Error(`Failed to create ${LIVE_BIN_DIR}: ${err}`);
  }
  for (const path of Object.values(LIVE_BIN_PATHS)) {
    if (await runSilent("test", ["-f", path]) === 0) continue;

    const { code, stderr } = await run("cc", ["-x", "c", "-o", path, "-"], {
      stdin: LIVE_BIN_SOURCE,
    });
    if (code !== 0) {
      const err = stderr.trim();
      throw new Error(
        `Failed to compile live stub ${path} with /usr/bin/cc: ${err}`,
      );
    }
  }
}

// Create a new claude-like pane with the given @pane_* options set. Pane is
// attached to a detached scratch window in the test session; its paneId is
// returned so scenarios can reference it in subsequent tmux queries.
//
// Fields not passed in opts are left unset — agentower.tsx reads `#{@pane_foo}`
// as empty string for unset options, which matches the fallback paths in
// parseRow (agentower.tsx:75-109).
export async function createClaudePane(opts: PaneOpts = {}): Promise<string> {
  const live = opts.liveCommand !== false;
  const agent = opts.agent ?? "claude";
  // Pick the per-agent live stub. Unknown agents fall back to the claude
  // stub so existing scenarios that pass `agent: "shell"` (negative tests)
  // still spawn a non-shell live pane — `isLivePaneCommand("shell", ...)`
  // returns false anyway so Agentower filters it out.
  const liveBinPath = LIVE_BIN_PATHS[agent] ?? LIVE_BIN_PATHS["claude"];
  const liveBinBasename = LIVE_BIN_BASENAMES[agent] ??
    LIVE_BIN_BASENAMES["claude"];
  const newWindowArgs = [
    "new-window",
    "-d",
    "-t",
    SESSION,
    "-P",
    "-F",
    "#{pane_id}",
  ];
  const startDir = opts.startDir ?? opts.cwd;
  if (startDir !== undefined) newWindowArgs.push("-c", startDir);
  const stub = `${liveBinPath} 99999${opts.ends ? ` ${opts.ends}` : ""}`;
  if (live && opts.shell) {
    newWindowArgs.push("exec sh");
  } else if (live) {
    // Execute the compiled stub directly so the kernel sets p_comm (and
    // tmux's #{pane_current_command}) to the basename matching the agent.
    // See LIVE_BIN_* constants for why argv[0] renaming via `exec -a` or
    // symlinks does not suffice on Darwin.
    newWindowArgs.push(stub);
  }
  const paneId = (await tmuxRun(newWindowArgs)).trim();
  if (live && opts.shell) {
    await tmuxRun(["send-keys", "-t", paneId, stub, "Enter"]);
  }

  if (live) {
    // Poll briefly so tmux reflects the post-execve p_comm rather than the
    // pane's initial foreground pgrp (fork'd stub not yet into execve).
    const deadline = Date.now() + 1000;
    let observed = "";
    while (Date.now() < deadline) {
      observed = (
        await tmuxRun([
          "list-panes",
          "-t",
          paneId,
          "-F",
          "#{pane_current_command}",
        ])
      ).trim();
      if (observed === liveBinBasename) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    if (observed !== liveBinBasename) {
      throw new Error(
        `createClaudePane liveCommand assertion failed: expected ` +
          `pane_current_command="${liveBinBasename}" but got "${observed}". ` +
          `The compiled stub at ${liveBinPath} did not produce the ` +
          `expected p_comm — check /usr/bin/cc availability and macOS ` +
          `code-sign / AMFI policy on ${LIVE_BIN_DIR}.`,
      );
    }
  }

  const pairs: Array<[string, string]> = [["@pane_agent", agent]];
  if (opts.status !== undefined) pairs.push(["@pane_status", opts.status]);
  if (opts.waitReason !== undefined) {
    pairs.push(["@pane_wait_reason", opts.waitReason]);
  }
  if (opts.prompt !== undefined) pairs.push(["@pane_prompt", opts.prompt]);
  if (opts.currentTool !== undefined) {
    pairs.push(["@pane_current_tool", opts.currentTool]);
  }
  if (opts.lastTool !== undefined) {
    pairs.push(["@pane_last_tool", opts.lastTool]);
  }
  if (opts.lastToolError !== undefined) {
    pairs.push(["@pane_last_tool_error", opts.lastToolError]);
  }
  if (opts.lastEditFile !== undefined) {
    pairs.push(["@pane_last_edit_file", opts.lastEditFile]);
  }
  if (opts.lastActivityAtSec !== undefined) {
    pairs.push(["@pane_last_activity_at", String(opts.lastActivityAtSec)]);
  }
  if (opts.sessionId !== undefined) {
    pairs.push(["@pane_session_id", opts.sessionId]);
  }
  if (opts.subagents !== undefined) {
    pairs.push(["@pane_subagents", opts.subagents]);
  }
  if (opts.cwd !== undefined) {
    pairs.push(["@pane_cwd", opts.cwd]);
  }
  if (opts.background !== undefined) {
    pairs.push(["@pane_background", opts.background]);
  }
  if (opts.backgroundUntilSec !== undefined) {
    pairs.push(["@pane_background_until", String(opts.backgroundUntilSec)]);
  }
  if (opts.userLabel !== undefined) {
    pairs.push(["@pane_user_label", opts.userLabel]);
  }
  if (opts.userLabelSession !== undefined) {
    pairs.push(["@pane_user_label_session", opts.userLabelSession]);
  }

  await Promise.all(
    pairs.map(([key, val]) =>
      tmuxRun(["set-option", "-t", paneId, "-p", key, val])
    ),
  );
  return paneId;
}

// Scenarios that name their own HOME keep it; everything else runs against
// this empty one. Without it Agentower reads the developer's real
// ~/.local/state/agent-usage and paints live account numbers into the usage
// footer — a value that differs per machine and is absent on CI, so any layout
// assertion taken here would not reproduce anywhere else.
let sandboxHome: string | null = null;

// Exposed so a scenario can seed fixtures into the same HOME Agentower will
// read, without having to invent its own temp dir.
export async function sandboxHomePath(): Promise<string> {
  if (sandboxHome === null) {
    sandboxHome = await mkdtemp("/tmp/agentower-e2e-home-");
  }
  return sandboxHome;
}

export async function sandboxEnv(): Promise<Record<string, string>> {
  const env: Record<string, string> = {
    HOME: await sandboxHomePath(),
    // A value left in the developer's shell collides with sandbox pane ids —
    // every fresh tmux server reissues %0, %1, … — and silently moves the
    // initial selection off the first row.
    AGENTOWER_FROM_PANE: "",
    // Likewise a client tty left there would aim every popup jump at a
    // client the sandbox server does not have.
    AGENTOWER_FROM_CLIENT: "",
  };
  // Bun keeps its transpiler cache under HOME, so a replaced HOME would start
  // every scenario cold and collect cache files; aim it back at the real one.
  // An inherited value passes through as it is, since an empty one is how the
  // cache is turned off. S8/S55 inject it inline for the same reason.
  const realHome = process.env.HOME;
  const cacheDir = process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH ??
    (realHome ? `${realHome}/Library/Caches/bun/@t@` : undefined);
  if (cacheDir !== undefined) env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = cacheDir;
  return env;
}

// Spawn Agentower as the direct command of a new tmux window. tmux passes the
// command to `default-shell -c`; agentower-main.ts is executable and carries its
// own shebang (`#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null`),
// so passing the bare path lets the shebang declare the flags — no drift risk
// between this string and agentower-main.ts:1.
//
// AGENTOWER_E2E_BIN swaps in a compiled binary instead. It is read here rather
// than taken as an option because most scenarios call spawnAgentower() with no
// arguments, so an option would never reach them; the env var lets one run of
// the suite exercise the shipped artifact.
//
// When Agentower exits, the window auto-closes (tmux default remain-on-exit=off),
// which is what waitForExit relies on.
export async function spawnAgentower(
  opts: {
    selfPane?: string;
    env?: Record<string, string>;
    // Skip the readiness wait so the caller can send keys before the first
    // frame. Pair it with startDelayMs, or the send races the spawn.
    waitForReady?: boolean;
    // Delay the exec by this many seconds' worth of milliseconds, so keys sent
    // in the meantime are already sitting in the pane's tty when the process
    // starts — the real prefix+e symptom, made deterministic.
    startDelayMs?: number;
    // Redirect the process's stderr here. agentower-bench.ts pairs it with
    // AGENTOWER_TRACE, whose marks would otherwise land in the pane and be
    // captured as part of the frame.
    traceFile?: string;
    args?: string[];
    // The directory its process starts in.
    cwd?: string;
  } = {},
): Promise<string> {
  const agentowerPath = process.env.AGENTOWER_E2E_BIN ??
    join(import.meta.dirname, "agentower-main.ts");
  // The path is interpolated into a string that tmux hands to `default-shell -c`,
  // so anything sh would re-read there is refused rather than escaped.
  if (/['"$`\\]/.test(agentowerPath)) {
    throw new Error(
      `Agentower path contains shell metacharacters, unsafe for sh -c: ${agentowerPath}`,
    );
  }
  // `tmux new-window -e K=V` sets K in the child's env (literal value, no
  // format expansion). Mirrors the interactive popup path where tmux.conf's
  // `bind-key e` writes `AGENTOWER_FROM_PANE` to session env via
  // `set-environment` before `display-popup` (the popup inherits session env
  // at spawn). Reserved `TMUX_PANE` is unsuitable — tmux clobbers it with
  // the spawned pane's own id when the process starts, so the originating-
  // pane id has to ride a non-reserved env var name.
  const env: Record<string, string> = {
    ...await sandboxEnv(),
    ...opts.env,
  };
  if (opts.selfPane !== undefined) {
    if (!/^%\d+$/.test(opts.selfPane)) {
      throw new Error(`selfPane must match %<digits>, got: ${opts.selfPane}`);
    }
    env.AGENTOWER_FROM_PANE = opts.selfPane;
  }
  const envArgs: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`invalid env key for tmux new-window: ${key}`);
    }
    if (value.includes("\n")) {
      throw new Error(`env value for ${key} contains newline`);
    }
    envArgs.push("-e", `${key}=${value}`);
  }
  const delayMs = opts.startDelayMs ?? 0;
  if (!Number.isInteger(delayMs) || delayMs < 0) {
    throw new Error(
      `startDelayMs must be a non-negative integer, got: ${delayMs}`,
    );
  }
  const traceFile = opts.traceFile ?? "";
  if (traceFile && /['"$`\\]/.test(traceFile)) {
    throw new Error(`traceFile contains shell metacharacters: ${traceFile}`);
  }
  const args = opts.args ?? [];
  for (const arg of args) {
    if (!/^--[a-z-]+$/.test(arg)) {
      throw new Error(`args must match --<lowercase>, got: ${arg}`);
    }
  }
  const argSuffix = args.map((a) => " " + a).join("");
  // `exec` rather than a plain call: the pane's tty is already open while sh
  // sleeps, so keys sent during the delay are buffered by the line discipline
  // and inherited by the real process — which is exactly what happens when a
  // user types while the popup binary is still loading.
  const command = delayMs === 0 && !traceFile
    ? `'${agentowerPath}'${argSuffix}`
    : `sh -c '${
      delayMs === 0 ? "" : `sleep ${delayMs / 1000}; `
    }exec "${agentowerPath}"${argSuffix}${
      traceFile ? ` 2>>"${traceFile}"` : ""
    }'`;
  await tmuxRun([
    "new-window",
    "-d",
    "-t",
    SESSION,
    "-n",
    AGENTOWER_WINDOW_NAME,
    ...(opts.cwd ? ["-c", opts.cwd] : []),
    ...envArgs,
    command,
  ]);
  const target = `${SESSION}:${AGENTOWER_WINDOW_NAME}`;
  if (opts.waitForReady === false) return target;
  await waitFor(
    target,
    // `n` leads the bottom key-hint bar, which drops keys from the right, so
    // it survives the narrowest scenario width: "n wait" in the compact form a
    // narrow list draws, "next wait" in the full one.
    (out) => /n wait|next wait|No agents/.test(out),
  );
  return target;
}

// Attach a real tmux client to `session` from a pane of its own host session
// on the same server, so the harness needs no pty; TMUX is unset there because
// tmux refuses to attach from inside a pane otherwise. The host is sized like
// setupServer's session so a client switching in does not shrink the Agentower
// window under `window-size latest`. Input sent to the returned hostPane
// reaches the client as keystrokes and counts as its activity.
let clientHosts = 0;
export async function attachClient(
  session: string,
): Promise<{ clientName: string; hostPane: string }> {
  const before = new Set(
    (await tmuxRun(["list-clients", "-F", "#{client_name}"]))
      .split("\n").filter(Boolean),
  );
  const hostPane = (await tmuxRun([
    "new-session",
    "-d",
    "-s",
    `clienthost-${++clientHosts}`,
    "-x",
    "200",
    "-y",
    "50",
    "-P",
    "-F",
    "#{pane_id}",
    `env -u TMUX tmux -L ${SOCKET} attach -t ${session}`,
  ])).trim();
  const deadline = Date.now() + DEFAULT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const added = (await tmuxRun(["list-clients", "-F", "#{client_name}"]))
      .split("\n").filter((name) => name && !before.has(name));
    if (added.length === 1) return { clientName: added[0], hostPane };
    if (added.length > 1) {
      throw new Error(`attachClient: expected one new client, got ${added}`);
    }
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  throw new Error(`attachClient timeout: no client attached to ${session}`);
}

// Send raw bytes as one write, so several events land in a single stdin read
// the way a pty releases a buffered burst or a trackpad fling arrives. sendKey
// issues one write per call and cannot produce that.
export async function sendBurst(target: string, seq: string): Promise<void> {
  const hex = [...new TextEncoder().encode(seq)].map((b) =>
    b.toString(16).padStart(2, "0")
  );
  await tmuxRun(["send-keys", "-t", target, "-H", ...hex]);
}

// Send a single key name (Down / Up / Enter / Escape / j / k) to the pane.
// tmux send-keys interprets these as key-name literals when unquoted.
export async function sendKey(target: string, key: string): Promise<void> {
  await tmuxRun(["send-keys", "-t", target, key]);
}

// Capture the target pane's visible text and strip ANSI (SGR-only retained
// via Agentower's sanitizeAnsi — though capture-pane -p without -e produces
// plain text, stripping is defensive in case the pane emits raw CSI).
export async function captureOutput(target: string): Promise<string> {
  const raw = await tmuxRun(["capture-pane", "-p", "-t", target]);
  return sanitizeAnsi(raw);
}

// Poll capture until predicate holds or timeout elapses. On timeout, the
// thrown error includes the last capture so failures are self-diagnosing.
export async function waitFor(
  target: string,
  predicate: (out: string) => boolean,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    last = await captureOutput(target);
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  throw new Error(
    `waitFor timeout after ${timeoutMs}ms on ${target}. Last capture:\n${last}`,
  );
}

// Poll list-windows until the Agentower window disappears (auto-close on
// Agentower exit). Works because spawnAgentower launches Agentower as the
// window's direct command, not inside a shell. Only one Agentower runs at a
// time by design; no per-target parameter.
export async function waitForExit(
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let windows = "";
  while (Date.now() < deadline) {
    windows = (
      await tmuxRun([
        "list-windows",
        "-t",
        SESSION,
        "-F",
        "#{window_name}",
      ])
    ).trim();
    if (!windows.split("\n").includes(AGENTOWER_WINDOW_NAME)) return;
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  throw new Error(
    `waitForExit timeout after ${timeoutMs}ms; Agentower window still present. Windows:\n${windows}`,
  );
}

// Kill the isolated server. Best-effort; safe to call multiple times.
// The compiled LIVE_BIN_DIR stub is intentionally NOT removed here — it is
// reused across every test within the same process (the file is
// only 33 KB and recompiling per-test would add ~50ms * N overhead). The
// `/tmp/agentower-e2e-bin-$PID` path is claimed by PID so concurrent test runs
// do not collide; the OS reclaims /tmp on reboot.
export async function teardown(): Promise<void> {
  await teardownInner();
  await tmuxRunAllowFail(["kill-server"]);
  if (sandboxHome !== null) {
    const dir = sandboxHome;
    sandboxHome = null;
    await rm(dir, { recursive: true }).catch(() => {});
  }
}

// ---- Inner server (agentower --snapshot / --restore) ----

// The binary calls a bare `tmux`, and its restore path ends in kill-server, so a
// mistake here would take down the developer's own server and this very session.
// TMUX_TMPDIR alone does not hold: TMUX beats it, run() cannot unset a variable,
// and a directory that is gone is silently ignored. `-S` beats -L and TMUX and
// stops with an error when its path is missing, and the shim first on PATH gives
// the binary the same `-S`.
interface InnerServer {
  dir: string;
  bin: string;
  socket: string;
  shim: string;
  shimLog: string;
  agentLog: string;
  realTmux: string;
}

let inner: InnerServer | null = null;

function requireInner(): InnerServer {
  if (inner === null) throw new Error("setupInner was not called");
  return inner;
}

export function innerPaths(): InnerServer {
  return requireInner();
}

const FAKE_AGENT = (log: string) =>
  `#!/bin/sh
printf '%s|%s|%s\\n' "$(basename "$0")" "$PWD" "$*" >> "${log}"
exec sleep 99999
`;

// A short path under /tmp: a socket path over 103 bytes fails with `File name too
// long`, and the session scratchpad is longer than that.
export async function setupInner(opts: { fakeAgents?: boolean } = {}): Promise<
  void
> {
  const dir = await realpath(await mkdtemp("/tmp/aw-"));
  const bin = join(dir, "bin");
  await mkdir(bin);
  const shim = join(bin, "tmux");
  const socket = join(dir, "inner.sock");
  const shimLog = join(dir, "tmux.log");
  const agentLog = join(dir, "agents.log");
  const { stdout } = await run("/bin/sh", ["-c", "command -v tmux"]);
  const realTmux = stdout.trim();
  await writeFile(
    shim,
    `#!/bin/sh
printf '%s\\n' "$*" >> "${shimLog}"
exec "${realTmux}" -S "${socket}" "$@"
`,
  );
  await chmod(shim, 0o755);
  if (opts.fakeAgents !== false) {
    for (const name of ["claude", "codex", "opencode"]) {
      await writeFile(join(bin, name), FAKE_AGENT(agentLog));
      await chmod(join(bin, name), 0o755);
    }
  }
  inner = { dir, bin, socket, shim, shimLog, agentLog, realTmux };
  const conf = join(await sandboxHomePath(), ".config/tmux/tmux.conf");
  await mkdir(dirname(conf), { recursive: true });
  await writeFile(conf, "set -g base-index 1\nset -g renumber-windows on\n");
}

// Everything the inner server and the binary see. Nothing is inherited, so TMUX,
// TMUX_PANE and the parent session's CLAUDE_* never reach them. The guard stops
// /etc/zshenv in a pane from replacing PATH and losing the shim and the fakes.
export async function innerEnv(): Promise<Record<string, string>> {
  const { bin, dir } = requireInner();
  return {
    ...await sandboxEnv(),
    PATH: `${bin}:${process.env.PATH}`,
    TMUX_TMPDIR: dir,
    __NIX_DARWIN_SET_ENVIRONMENT_DONE: "1",
    TERM: "xterm-256color",
    USER: process.env.USER ?? "",
  };
}

export async function innerTmux(args: string[]): Promise<string> {
  const { realTmux, socket } = requireInner();
  const { code, stdout, stderr } = await run(
    realTmux,
    ["-S", socket, "-u", ...args],
    { clearEnv: true, env: await innerEnv() },
  );
  if (code !== 0) {
    throw new Error(
      `inner tmux ${args.join(" ")} failed (code ${code}): ${stderr.trim()}`,
    );
  }
  return stdout;
}

async function teardownInner(): Promise<void> {
  if (inner === null) return;
  const { dir } = inner;
  await innerTmux(["kill-server"]).catch(() => {});
  inner = null;
  await rm(dir, { recursive: true }).catch(() => {});
}

function agentowerBin(): string {
  return process.env.AGENTOWER_E2E_BIN ??
    join(import.meta.dirname, "agentower-main.ts");
}

export async function runInnerCli(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const merged = { ...await innerEnv(), ...env };
  await assertShimFirst(merged);
  return await run(agentowerBin(), args, { clearEnv: true, env: merged });
}

async function assertShimFirst(env: Record<string, string>): Promise<void> {
  const { shim } = requireInner();
  const { stdout } = await run("/bin/sh", ["-c", "command -v tmux"], {
    clearEnv: true,
    env,
  });
  if (stdout.trim() !== shim) {
    throw new Error(`tmux resolves to ${stdout.trim()}, not ${shim}`);
  }
}

// Exits 99 unless the tmux this very process would run is the shim. The check
// has to live here: a one-string window command goes through `default-shell -c`
// and /etc/zshenv, so a check made from the test process proves nothing about
// the pane. Several arguments reach execvp with no shell in between.
const SHIM_GUARD =
  '[ "$(command -v tmux)" = "$1" ] || exit 99; shift; exec "$@"';

function guardedCommand(
  env: Record<string, string>,
  args: string[],
): string[] {
  return [
    "/usr/bin/env",
    "-i",
    ...Object.entries(env).map(([key, value]) => `${key}=${value}`),
    "/bin/sh",
    "-c",
    SHIM_GUARD,
    "sh",
    requireInner().shim,
    agentowerBin(),
    ...args,
  ];
}

// The binary in a pane with a real tty, so its prompt and attach work. Outer: a
// window of the -L server, which is the terminal the user would be at. Inner: a
// pane of the server the binary manages, the case it has to refuse. remain-on-exit
// keeps the pane so paneExitCode can read how the process ended.
export async function spawnRestore(
  args: string[],
  opts: { server?: "outer" | "inner" } = {},
): Promise<string> {
  const command = guardedCommand(await innerEnv(), args);
  if (opts.server === "inner") {
    await innerTmux(["set-option", "-g", "remain-on-exit", "on"]);
    const pane = await innerTmux([
      "new-window",
      "-d",
      "-P",
      "-F",
      "#{pane_id}",
      ...command,
    ]);
    return pane.trim();
  }
  await tmuxRun(["set-option", "-g", "remain-on-exit", "on"]);
  const pane = await tmuxRun([
    "new-window",
    "-d",
    "-t",
    SESSION,
    "-P",
    "-F",
    "#{pane_id}",
    ...command,
  ]);
  return pane.trim();
}

// A client of the inner server, attached from a window of the -L server, so the
// inner server has somewhere to open a popup.
export async function attachInnerClient(): Promise<void> {
  const { realTmux, socket } = requireInner();
  await tmuxRun([
    "new-window",
    "-d",
    "-t",
    SESSION,
    "/usr/bin/env",
    "-i",
    ...Object.entries(await innerEnv()).map(([key, value]) =>
      `${key}=${value}`
    ),
    realTmux,
    "-S",
    socket,
    "attach",
  ]);
}

const POPUP_GUARD = '[ "$(command -v tmux)" = "$1" ] || exit 99; shift; ' +
  '"$@" >"$AW_POPUP_OUT" 2>&1; echo $? >"$AW_POPUP_CODE"';

// The binary in a display-popup of the inner server. The popup's screen is gone
// once it closes, so the output and the exit code go to files. Not awaited: a
// guard that let the prompt through would hold the popup open until teardown.
export async function spawnInnerPopup(
  args: string[],
  files: { out: string; code: string },
): Promise<void> {
  const { realTmux, socket, shim } = requireInner();
  const env = {
    ...await innerEnv(),
    AW_POPUP_OUT: files.out,
    AW_POPUP_CODE: files.code,
  };
  run(realTmux, [
    "-S",
    socket,
    "-u",
    "display-popup",
    "-E",
    "-w",
    "120",
    "-h",
    "30",
    "/usr/bin/env",
    "-i",
    ...Object.entries(env).map(([key, value]) => `${key}=${value}`),
    "/bin/sh",
    "-c",
    POPUP_GUARD,
    "sh",
    shim,
    agentowerBin(),
    ...args,
  ], { clearEnv: true, env: await innerEnv() }).catch(() => {});
}

export async function paneExitCode(
  pane: string,
  runner: (args: string[]) => Promise<string> = tmuxRun,
): Promise<number> {
  const deadline = Date.now() + DEFAULT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const out = (await runner([
      "display",
      "-p",
      "-t",
      pane,
      "#{pane_dead} #{pane_dead_status}",
    ])).trim();
    const [dead, status] = out.split(" ");
    if (dead === "1") return Number(status);
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  throw new Error(`paneExitCode timeout on ${pane}`);
}

// With the history: the line tmux adds to a dead pane scrolls its first lines off
// the visible screen.
export async function innerCapture(pane: string): Promise<string> {
  return sanitizeAnsi(
    await innerTmux(["capture-pane", "-p", "-S", "-", "-t", pane]),
  );
}

// A pane of the inner server running a stub whose process name passes
// isLivePaneCommand, carrying what an agent's hooks would have written.
export async function createInnerAgentPane(opts: {
  target: string;
  agent: "claude" | "codex" | "opencode";
  sessionId: string;
  cwd: string;
  prompt?: string;
  userLabel?: string;
}): Promise<string> {
  await ensureLiveBin();
  const paneId = (await innerTmux([
    "split-window",
    "-d",
    "-P",
    "-F",
    "#{pane_id}",
    "-t",
    opts.target,
    "-c",
    opts.cwd,
    LIVE_BIN_PATHS[opts.agent],
    "99999",
  ])).trim();
  const expected = LIVE_BIN_BASENAMES[opts.agent];
  const deadline = Date.now() + 1000;
  let observed = "";
  while (Date.now() < deadline && observed !== expected) {
    observed = (await innerTmux([
      "display",
      "-p",
      "-t",
      paneId,
      "#{pane_current_command}",
    ])).trim();
    if (observed !== expected) await new Promise((r) => setTimeout(r, 25));
  }
  if (observed !== expected) {
    throw new Error(`inner agent pane runs ${observed}, not ${expected}`);
  }
  const options: Array<[string, string]> = [
    ["@pane_agent", opts.agent],
    ["@pane_session_id", opts.sessionId],
    ["@pane_prompt", opts.prompt ?? ""],
  ];
  if (opts.userLabel !== undefined) {
    options.push(["@pane_user_label", opts.userLabel]);
    options.push(["@pane_user_label_session", opts.sessionId]);
  }
  for (const [key, value] of options) {
    await innerTmux(["set-option", "-p", "-t", paneId, key, value]);
  }
  return paneId;
}

export async function shimCalls(): Promise<string[]> {
  const text = await readFile(requireInner().shimLog, "utf8");
  return text.split("\n").filter(Boolean);
}

export async function agentCalls(): Promise<string[]> {
  const text = await readFile(requireInner().agentLog, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean);
}
