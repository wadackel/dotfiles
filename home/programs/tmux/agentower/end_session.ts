// What `x` (stop the agent) and `X` (close its window) do. The App plans an
// action with readEndPlan, asks when the plan carries a reason, and hands it
// to a detached `agentower --end <request>` (runEnd), so an action goes on
// when the popup that started it closes. No ink here.

import { appendFile } from "node:fs/promises";
import { run } from "../../agents/lib/proc.ts";
import {
  type AgentProcess,
  parseProcesses,
  processAncestry,
} from "../shared/agent-presence.ts";
import {
  expireBackground,
  type PaneRow,
  type PaneSnapshot,
  selectPaneRows,
  stripControlBytes,
} from "./pane_row.ts";
import { readSnapshots, tmux } from "./snapshots.ts";

export interface EndRequest {
  op: "stop" | "close";
  paneId: string;
  // What the row showed when the key was pressed; both empty for a free
  // window. A pane that has since changed hands is left alone.
  agent: string;
  sessionId: string;
  // The keys of the losses the user answered `y` to. A plan with any other
  // one stops: a question can stand for minutes while the window changes.
  accepted: string[];
  // False once the question said only the agent would stop.
  closes: boolean;
}

// Something the action would end, `text` as the question words it.
interface Loss {
  key: string;
  kind: "agent" | "job" | "pane";
  text: string;
}

export interface EndProcess extends AgentProcess {
  pgid: number;
  // The foreground process group of its terminal.
  tpgid: number;
}

export type EndProcesses = Map<number, EndProcess>;

interface AgentTarget {
  paneId: string;
  agent: string;
  // null when no process of the pane could be named as the agent.
  pid: number | null;
  // Whether a turn may be going on in it.
  busy: boolean;
  // Whether the pane's own process goes with it, and tmux then closes the
  // pane: the agent is that process or runs under a `sh -c` or a wrapper. An
  // interactive shell gives each job a process group of its own.
  endsPane: boolean;
}

export type EndPlan =
  // The pane is no longer what the key was pressed on.
  | { kind: "gone" }
  // A free window that is its session's last.
  | { kind: "kept" }
  | {
    kind: "act";
    losses: Loss[];
    // False for `x`, and for `X` on a session's last window.
    closes: boolean;
    windowId: string;
    // Every pane of the window.
    paneIds: string[];
    agents: AgentTarget[];
    tree: AgentTree;
  };

const PS_ARGS = ["-A", "-o", "pid=,ppid=,pgid=,tpgid=,comm="];

export function parseEndProcesses(raw: string): EndProcesses {
  const result: EndProcesses = new Map();
  for (const line of raw.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const [proc] = parseProcesses(`${m[1]} ${m[2]} ${m[5]}`).values();
    if (!proc) continue;
    // A login shell's name starts with `-`.
    result.set(proc.pid, {
      ...proc,
      name: stripControlBytes(proc.name.replace(/^-/, "")),
      pgid: Number(m[3]),
      tpgid: Number(m[4]),
    });
  }
  return result;
}

const SHELLS: ReadonlySet<string> = new Set([
  "zsh",
  "bash",
  "fish",
  "sh",
  "dash",
  "ksh",
  "tcsh",
  "nu",
]);

// The agent is the outermost process of that name in the foreground group:
// the same group tmux reads pane_current_command from, which is what put the
// pane on the list. An agent started by the agent's own tools runs deeper.
export function agentPid(
  panePid: number,
  agent: string,
  procs: EndProcesses,
): number | null {
  let best: { pid: number; depth: number } | null = null;
  for (const proc of procs.values()) {
    if (proc.pgid !== proc.tpgid) continue;
    // Claude Code installed through npm runs as `node`.
    if (
      proc.name !== agent && !(agent === "claude" && proc.name === "node")
    ) continue;
    const depth = processAncestry(proc.pid, procs)
      .findIndex((p) => p.pid === panePid);
    if (depth === -1 || (best && best.depth <= depth)) continue;
    best = { pid: proc.pid, depth };
  }
  return best?.pid ?? null;
}

// The agents of a window, and the processes between them and their panes.
interface AgentTree {
  agents: ReadonlySet<number>;
  above: ReadonlySet<number>;
}

const NO_AGENTS: AgentTree = { agents: new Set(), above: new Set() };

// What runs in a pane besides its shell and its agent. The children are read
// rather than pane_current_command, which names only the foreground: closing
// the window ends a job left with `&` as well, also one of a shell the agent
// was started from further down.
function paneJobs(
  { row, panePid }: PaneSnapshot,
  procs: EndProcesses,
  { agents, above }: AgentTree,
): string[] {
  if (panePid === null || agents.has(panePid)) return [];
  const root = procs.get(panePid);
  if (!above.has(panePid) && !(root && SHELLS.has(root.name))) {
    return [row.currentCommand || root?.name || "a process"];
  }
  const jobsOf = (parent: number): string[] => {
    const inShell = SHELLS.has(procs.get(parent)?.name ?? "");
    return [...procs.values()].filter((p) => p.ppid === parent).flatMap((p) => {
      if (agents.has(p.pid)) return [];
      if (above.has(p.pid)) return jobsOf(p.pid);
      return inShell ? [p.name] : [];
    });
  };
  return jobsOf(panePid);
}

// Empty only for the states in which the agent has nothing under way: any
// state a writer adds later asks until it is listed here.
function busyText({ row, title }: PaneSnapshot, shown: PaneRow): string {
  // A Codex its hooks have not registered says what it does only in its title.
  if (shown.startup) {
    if (title.includes("Action Required")) return "waiting for an answer";
    return /[\u2801-\u28ff]/.test(title) ? "running" : "";
  }
  if (shown.status === "idle" || shown.status === "error") return "";
  if (shown.status === "waiting") {
    return shown.waitReason === "idle prompt"
      ? ""
      : `waiting for ${shown.waitReason || "an answer"}`;
  }
  return row.status || "state unknown";
}

// Keyed by name, not pid: a loop in a shell runs a new process each round, and
// `y` would never match. A second job of a name is told apart by its count.
function jobLosses(
  pane: PaneSnapshot,
  procs: EndProcesses,
  tree: AgentTree,
): Loss[] {
  const seen = new Map<string, number>();
  return paneJobs(pane, procs, tree).map((name) => {
    const nth = (seen.get(name) ?? 0) + 1;
    seen.set(name, nth);
    return {
      key: `job ${pane.row.paneId} ${name} ${nth}`,
      kind: "job",
      text: name,
    };
  });
}

// Another pane of the window is a loss itself, shell or not, and so is each
// job in it; the question names its agent and jobs, or else its shell.
function otherPaneLosses(
  pane: PaneSnapshot,
  agent: string | undefined,
  procs: EndProcesses,
  tree: AgentTree,
): Loss[] {
  const { paneId, currentCommand } = pane.row;
  const jobs = jobLosses(pane, procs, tree);
  return [
    {
      key: `pane ${paneId}`,
      kind: "pane",
      text: agent ?? (jobs.length > 0 ? "" : currentCommand || "a pane"),
    },
    ...jobs.map((loss) => ({ ...loss, kind: "pane" as const })),
  ];
}

// What the question names, most telling first; empty when nothing is lost.
export function lossTexts(losses: Loss[]): string[] {
  const texts = (kind: Loss["kind"]) => [
    ...new Set(
      losses.filter((l) => l.kind === kind && l.text).map((l) => l.text),
    ),
  ];
  const jobs = texts("job");
  const panes = texts("pane");
  return [
    ...texts("agent"),
    ...(jobs.length > 0
      ? [`${jobs.join(", ")} ${jobs.length === 1 ? "is" : "are"} running`]
      : []),
    ...(panes.length > 0 ? [`also open: ${panes.join(", ")}`] : []),
  ];
}

// `list-panes -a` prints the panes of a window linked into two sessions once
// for each, and closing the window empties either session it is alone in.
function isLastWindow(snapshots: PaneSnapshot[], windowId: string): boolean {
  const windows = new Map<string, Set<string>>();
  for (const s of snapshots) {
    const ids = windows.get(s.sessionName) ?? new Set();
    windows.set(s.sessionName, ids.add(s.windowId));
  }
  return [...windows.values()].some((ids) =>
    ids.size === 1 && ids.has(windowId)
  );
}

export function planEnd(
  request: EndRequest,
  snapshots: PaneSnapshot[],
  procs: EndProcesses,
  nowSec: number,
): EndPlan {
  const target = snapshots.find((s) => s.row.paneId === request.paneId);
  if (!target) return { kind: "gone" };
  const { windowId } = target;
  const panes = [
    ...new Map(
      snapshots.filter((s) => s.windowId === windowId)
        .map((s) => [s.row.paneId, s]),
    ).values(),
  ];
  const rows = new Map(
    selectPaneRows(panes, procs)
      .map((row) => [row.paneId, expireBackground(row, nowSec)]),
  );
  const last = isLastWindow(snapshots, windowId);
  const closes = request.op === "close" && request.closes && !last;
  const paneIds = panes.map((p) => p.row.paneId);

  if (!request.agent) {
    if (request.op !== "close" || rows.size > 0) return { kind: "gone" };
    if (last) return { kind: "kept" };
    const losses = panes.flatMap((p) => jobLosses(p, procs, NO_AGENTS));
    return {
      kind: "act",
      losses,
      closes,
      windowId,
      paneIds,
      agents: [],
      tree: NO_AGENTS,
    };
  }

  const row = rows.get(request.paneId);
  if (
    !row || row.agent !== request.agent || row.sessionId !== request.sessionId
  ) return { kind: "gone" };
  // Closing the window ends the other agents in it too, and they are stopped
  // the same way first: a hangup leaves a Codex command running in its daemon.
  const agents = panes.flatMap(({ row: { paneId }, panePid }) => {
    const { agent, status } = rows.get(paneId) ?? {};
    if (!agent || panePid === null) return [];
    if (paneId !== request.paneId && !closes) return [];
    const pid = agentPid(panePid, agent, procs);
    const endsPane = pid !== null &&
      procs.get(pid)?.pgid === procs.get(panePid)?.pgid;
    return [{ paneId, agent, pid, busy: status !== "idle", endsPane }];
  });
  const own = agents.find((a) => a.paneId === request.paneId)?.pid ?? null;
  const pids = agents.flatMap(({ pid }) => pid ?? []);
  const tree: AgentTree = {
    agents: new Set(pids),
    above: new Set(
      pids.flatMap((pid) => processAncestry(pid, procs).map((p) => p.pid)),
    ),
  };
  const losses: Loss[] = [];
  const busy = busyText(target, row);
  if (busy) losses.push({ key: "agent", kind: "agent", text: busy });
  // Claude Code from npm, or a dev server in a pane whose Claude was killed
  // before it could clear its marks: the name does not tell.
  if (own !== null && procs.get(own)?.name === "node") {
    losses.push({ key: "node", kind: "job", text: "node" });
  }
  if (closes) {
    if (own !== null) losses.push(...jobLosses(target, procs, tree));
    for (const pane of panes) {
      if (pane !== target && pane.panePid !== null) {
        const agent = rows.get(pane.row.paneId)?.agent;
        losses.push(...otherPaneLosses(pane, agent, procs, tree));
      }
    }
  }
  return { kind: "act", losses, closes, windowId, paneIds, agents, tree };
}

async function readTmuxAndPs(): Promise<[PaneSnapshot[], EndProcesses]> {
  const [snapshots, ps] = await Promise.all([
    readSnapshots(),
    run("ps", PS_ARGS),
  ]);
  if (ps.code !== 0) throw new Error(`ps: ${ps.stderr.trim()}`);
  return [snapshots, parseEndProcesses(ps.stdout)];
}

export async function readEndPlan(request: EndRequest): Promise<EndPlan> {
  const [snapshots, procs] = await readTmuxAndPs();
  return planEnd(request, snapshots, procs, Math.floor(Date.now() / 1000));
}

// ---- `agentower --end <request>` ----

export const END_EXIT = {
  done: 0,
  failed: 1,
  // The window was its session's last, so only the agent was stopped.
  kept: 3,
  notStopped: 4,
  // The pane changed since the key was pressed; nothing was done.
  changed: 5,
  // The agents have stopped, but something new runs in the window.
  stillUsed: 6,
} as const;

const STOP_TIMEOUT_MS = 5000;
const POLL_MS = 50;
// Codex takes the first Ctrl+C as an interrupt, or to clear a draft, and
// quits on the next one.
const CTRL_C_INTERVAL_MS = 400;
const ESCAPE_INTERVAL_MS = 250;
// A shell that gets its terminal back runs its prompt's commands first.
const PROMPT_SETTLE_MS = 1500;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitGone(pid: number, untilMs: number): Promise<boolean> {
  while (isAlive(pid)) {
    if (Date.now() >= untilMs) return false;
    await sleep(POLL_MS);
  }
  return true;
}

// With synchronize-panes on, tmux would send the key to the panes beside it.
const ALONE = "#{!:#{pane_synchronized}}";

const readFormat = async (paneId: string, format: string) =>
  (await tmux(["display-message", "-p", "-t", paneId, format])).trim();

// A pane in copy mode takes the key itself. All in one call, so nothing
// changes between leaving the mode, the test and the key.
const pressKey = (paneId: string, key: string, condition = ALONE) =>
  tmux([
    "copy-mode",
    "-q",
    "-t",
    paneId,
    ";",
    "if-shell",
    "-F",
    "-t",
    paneId,
    condition,
    `send-keys -t ${paneId} ${key}`,
  ]);

// Ctrl+C, because on a signal Codex dies without resetting the terminal and
// the command it was running lives on in the shared `codex app-server`.
// Only while its alternate screen is up: Codex leaves that up to two seconds
// after the last press and then prints its resume command, and one more Ctrl+C
// is a SIGINT by then, which cuts that off.
async function quitCodex(
  paneId: string,
  pid: number,
  deadline: number,
): Promise<boolean> {
  const hasScreen = await readFormat(paneId, "#{alternate_on}") === "1";
  const condition = hasScreen ? `#{&&:#{alternate_on},${ALONE}}` : ALONE;
  for (let press = 1; isAlive(pid) && Date.now() < deadline; press++) {
    await pressKey(paneId, "C-c", condition);
    // Without a screen (`--no-alt-screen`) nothing tells when it is quitting.
    const interval = hasScreen || press < 2
      ? CTRL_C_INTERVAL_MS
      : 5 * CTRL_C_INTERVAL_MS;
    await waitGone(pid, Math.min(deadline, Date.now() + interval));
  }
  return !isAlive(pid);
}

// opencode's window is a client of the shared `opencode serve`, which goes on
// with the turn and its command however the client ends. Two Escapes, read
// apart, interrupt them; the third is for a dialog that takes the first.
async function interruptOpencode(paneId: string): Promise<boolean> {
  if (await readFormat(paneId, ALONE) !== "1") return false;
  for (let press = 0; press < 3; press++) {
    await pressKey(paneId, "Escape");
    await sleep(ESCAPE_INTERVAL_MS);
  }
  return true;
}

async function stopAgent(
  { paneId, agent, pid, busy }: AgentTarget,
  deadline: number,
): Promise<boolean> {
  if (pid === null) return false;
  if (agent === "codex") return await quitCodex(paneId, pid, deadline);
  if (agent === "opencode" && busy && !await interruptOpencode(paneId)) {
    return false;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // exited on its own; waitGone tells
  }
  return await waitGone(pid, deadline);
}

// The count is taken again inside tmux, which runs one command at a time: two
// `X` on a session's last two windows would each have read two. The id is
// compared because tmux tests another window when `-t` names one that is gone.
async function closeWindow(windowId: string): Promise<boolean> {
  try {
    const out = await tmux([
      "if-shell",
      "-F",
      "-t",
      windowId,
      `#{&&:#{==:#{window_id},${windowId}},#{==:#{session_windows},1}}`,
      "display-message -p kept",
      `kill-window -t ${windowId}`,
    ]);
    return out.trim() !== "kept";
  } catch (e) {
    // It went in the moment since it was read.
    if (/can't find/.test(String(e))) return true;
    throw e;
  }
}

// The window once its agents have stopped, which can take seconds: the user
// may have split it by then, started something in its shell or closed it.
async function windowSince(
  plan: EndPlan & { kind: "act" },
): Promise<"same" | "used" | "gone"> {
  const known = new Set(plan.losses.map((l) => l.key));
  const deadline = Date.now() + PROMPT_SETTLE_MS;
  while (true) {
    const [snapshots, procs] = await readTmuxAndPs();
    const panes = snapshots.filter((s) => s.windowId === plan.windowId);
    if (panes.length === 0) return "gone";
    if (panes.some((p) => !plan.paneIds.includes(p.row.paneId))) return "used";
    if (
      panes.flatMap((p) => jobLosses(p, procs, plan.tree))
        .every((loss) => known.has(loss.key))
    ) return "same";
    if (Date.now() >= deadline) return "used";
    await sleep(POLL_MS);
  }
}

const holdPane = (paneId: string) =>
  tmux(["set-option", "-p", "-t", paneId, "remain-on-exit", "on"]);

// A shell in place of the agent that was the pane's own command, where it was
// started. A wrapper still busy after the agent keeps its pane and the hold.
async function revivePane(paneId: string): Promise<void> {
  const deadline = Date.now() + PROMPT_SETTLE_MS;
  while (true) {
    const dead = (await tmux([
      "display-message",
      "-p",
      "-t",
      paneId,
      "#{pane_dead}",
    ])).trim();
    if (dead === "1") break;
    if (Date.now() >= deadline) return;
    await sleep(POLL_MS);
  }
  const shell = (await tmux(["show-options", "-gv", "default-shell"])).trim();
  await tmux(["respawn-pane", "-t", paneId, `exec '${shell || "/bin/sh"}'`]);
  await tmux(["set-option", "-p", "-u", "-t", paneId, "remain-on-exit"]);
}

async function endSession(request: EndRequest): Promise<number> {
  const plan = await readEndPlan(request);
  if (plan.kind === "gone") return END_EXIT.changed;
  if (plan.kind === "kept") return END_EXIT.kept;
  if (plan.losses.some((l) => !request.accepted.includes(l.key))) {
    return END_EXIT.changed;
  }
  // Held open, a pane that ends with its agent cannot take the window, and
  // with a last window the session, before closeWindow has counted.
  const held = plan.agents.filter((a) => a.endsPane);
  await Promise.all(held.map((a) => holdPane(a.paneId)));
  const deadline = Date.now() + STOP_TIMEOUT_MS;
  const stopped = await Promise.all(
    plan.agents.map((agent) => stopAgent(agent, deadline)),
  );
  const code = await afterStop(request, plan, !stopped.includes(false));
  if (code !== END_EXIT.done || request.op === "stop") {
    // One that did not stop in time may still end, so its pane stays held.
    const ended = held.filter((a) => stopped[plan.agents.indexOf(a)]);
    await Promise.all(ended.map((a) => revivePane(a.paneId)));
  }
  return code;
}

async function afterStop(
  request: EndRequest,
  plan: EndPlan & { kind: "act" },
  stopped: boolean,
): Promise<number> {
  if (!stopped) return END_EXIT.notStopped;
  if (request.op === "stop") return END_EXIT.done;
  if (!plan.closes) return END_EXIT.kept;
  if (plan.agents.length > 0) {
    const now = await windowSince(plan);
    if (now === "gone") return END_EXIT.done;
    if (now === "used") return END_EXIT.stillUsed;
  }
  return await closeWindow(plan.windowId) ? END_EXIT.done : END_EXIT.kept;
}

function parseRequest(raw: string | undefined): EndRequest | null {
  try {
    const r = JSON.parse(raw ?? "");
    return (r.op === "stop" || r.op === "close") &&
        typeof r.paneId === "string" && typeof r.agent === "string" &&
        typeof r.sessionId === "string" && typeof r.closes === "boolean" &&
        Array.isArray(r.accepted)
      ? r
      : null;
  } catch {
    return null;
  }
}

// The popup may be gone by the time an action fails, so a failure is also
// kept here.
async function logFailure(request: EndRequest, what: string): Promise<void> {
  const home = process.env.HOME;
  if (!home) return;
  const { op, paneId, agent } = request;
  await appendFile(
    `${home}/Library/Logs/agentower-end.log`,
    `${new Date().toISOString()} ${op} ${paneId} ${agent || "free"}: ${what}\n`,
  ).catch(() => {});
}

export async function runEnd(argv: string[]): Promise<number> {
  const request = parseRequest(argv[argv.indexOf("--end") + 1]);
  if (!request) {
    console.error("usage: agentower --end <request json>");
    return 2;
  }
  try {
    const code = await endSession(request);
    if (code === END_EXIT.notStopped) await logFailure(request, "did not stop");
    if (code === END_EXIT.stillUsed) {
      await logFailure(request, "stopped, but the window is in use again");
    }
    if (code === END_EXIT.changed) {
      await logFailure(request, "the pane changed, nothing done");
    }
    return code;
  } catch (e) {
    await logFailure(request, String(e));
    return END_EXIT.failed;
  }
}
