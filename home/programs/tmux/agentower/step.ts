// `--next` / `--prev`: move one tmux client to the next or previous agent pane
// in the list's order, without opening Agentower. tmux.conf binds them to the
// user keys WezTerm sends for Cmd+] / Cmd+[, passing the client that pressed
// and its pane. Kept apart from agentower.tsx so a key press never loads ink.

import { run } from "../../agents/lib/proc.ts";
import { parseProcesses } from "../shared/agent-presence.ts";
import {
  isStartupCodex,
  PANE_SNAPSHOT_FORMAT,
  parsePaneSnapshot,
  selectPaneRows,
} from "./pane_row.ts";

// The pane `step` panes after `from` in `order` (every pane, in list-panes -a
// order) that is an agent pane, wrapping at either end. Walking every pane
// rather than the agent rows alone is what lets a shell window resolve to the
// agent next to it. Null when no agent pane other than `from` exists.
export function stepTarget(
  order: string[],
  agents: Set<string>,
  from: string,
  step: 1 | -1,
): string | null {
  const n = order.length;
  const start = order.indexOf(from);
  for (let i = 1; i <= n; i++) {
    const at = start === -1 && step === -1 ? n - i : start + step * i;
    const pane = order[((at % n) + n) % n];
    if (pane !== from && agents.has(pane)) return pane;
  }
  return null;
}

// -u: under run-shell the locale is whatever the server started with, and a
// client without UTF-8 rewrites the \x1f separators to `_`.
async function tmux(args: string[]): Promise<string> {
  const { code, stdout, stderr } = await run("tmux", ["-u", ...args]);
  if (code !== 0) throw new Error(`tmux ${args[0]}: ${stderr.trim()}`);
  return stdout;
}

// The sidebar and the dashboard follow their client on a one-second tick;
// SIGURG has them read it now. Its default action is to ignore, so one started
// from an older binary without the handler is not killed by it.
export function isFollower(args: string): boolean {
  return /agentower/.test(args) && /\s--(sidebar|dashboard)(\s|$)/.test(args);
}

async function nudgeFollowers(): Promise<void> {
  const ps = await run("ps", ["-A", "-o", "pid=,args="]);
  for (const line of ps.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match || !isFollower(match[2])) continue;
    try {
      process.kill(Number(match[1]), "SIGURG");
    } catch {
      // gone since ps, or another user's
    }
  }
}

export async function runStep(argv: string[]): Promise<number> {
  const step = argv.includes("--prev") ? -1 : 1;
  const [clientTty, fromPane] = argv.filter((arg) => !arg.startsWith("--"));
  if (!clientTty || !fromPane) {
    console.error("usage: agentower --next|--prev <client_tty> <pane_id>");
    return 2;
  }
  const snapshots =
    (await tmux(["list-panes", "-a", "-F", PANE_SNAPSHOT_FORMAT]))
      .split("\n")
      .flatMap((line) => {
        const snapshot = parsePaneSnapshot(line);
        return snapshot ? [snapshot] : [];
      });
  let procs = parseProcesses("");
  if (snapshots.some(isStartupCodex)) {
    const ps = await run("ps", ["-A", "-o", "pid=,ppid=,comm="]);
    if (ps.code === 0) procs = parseProcesses(ps.stdout);
  }
  const agents = new Set(selectPaneRows(snapshots, procs).map((r) => r.paneId));
  const target = stepTarget(
    snapshots.map((s) => s.row.paneId),
    agents,
    fromPane,
    step,
  );
  if (target === null) return 0;
  await tmux([
    "switch-client",
    "-c",
    clientTty,
    "-t",
    target,
    ";",
    "select-window",
    "-t",
    target,
    ";",
    "select-pane",
    "-t",
    target,
  ]);
  await nudgeFollowers();
  return 0;
}
