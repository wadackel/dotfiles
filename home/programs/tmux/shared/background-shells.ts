// What an agent's background work is, and whether a background shell is a job
// the agent waits for or a server it left running for the user. Shared by the
// pane-status writers that can see such work (claude-pane-status.ts,
// opencode/plugin/tui.ts).

import { run } from "../../agents/lib/proc.ts";

// --- Summary ---

const KINDS: Record<string, string> = {
  shell: "shell",
  monitor: "monitor",
  subagent: "agent",
  workflow: "workflow",
  teammate: "teammate",
};

export function backgroundKind(type: string): string {
  return KINDS[type] ?? "task";
}

/** The value of `@pane_background`: `agent 1 · shell 2`. */
export function backgroundSummary(kinds: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const kind of kinds) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  return [...counts].map(([kind, n]) => `${kind} ${n}`).join(" · ");
}

// --- Servers ---

// A background shell, as the process table shows it.
export interface ShellProbe {
  // TCP ports the shell's process tree listens on.
  ports: readonly number[];
  // A headless browser in the tree that does not listen itself: a client the
  // job drives, as Playwright's browsers are for its webServer.
  headlessClient: boolean;
  startedAtSec: number;
}

// macOS answers a bind to port 0 from net.inet.ip.portrange.first (49152) up;
// servers started for the user name a port below it.
const EPHEMERAL_PORT_FIRST = 49152;

// A dev server or preview keeps listening on the port it was given, and the
// agent waits for nobody while it runs. A job that serves itself binds port
// 0 or drives a headless browser, and ends.
export function leftForUser(p: ShellProbe): boolean {
  return !p.headlessClient &&
    p.ports.some((port) => port < EPHEMERAL_PORT_FIRST);
}

// --- Process table ---

export interface ProcRow {
  pid: number;
  ppid: number;
  etimeSec: number;
  name: string;
  command: string;
}

// `ps -o etime`: [[dd-]hh:]mm:ss.
export function parseEtime(raw: string): number | null {
  const m = raw.trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return null;
  const [, d, h, min, s] = m.map((v) => Number(v ?? 0));
  return ((d * 24 + h) * 60 + min) * 60 + s;
}

export function parseProcRows(output: string): ProcRow[] {
  return output.split("\n").flatMap((line) => {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s?(.*)$/);
    const etimeSec = m ? parseEtime(m[3]) : null;
    if (!m || etimeSec === null) return [];
    const name = m[4].replace(/^\.(.+)-wrapp(?:ed)?$/, "$1");
    return [{
      pid: Number(m[1]),
      ppid: Number(m[2]),
      etimeSec,
      name,
      command: m[5],
    }];
  });
}

// `lsof -F pn`: a `p<pid>` line, then an `n<addr>:<port>` line per socket.
export function parseListeners(output: string): Map<number, number[]> {
  const out = new Map<number, number[]>();
  let pid = 0;
  for (const line of output.split("\n")) {
    if (/^p\d+$/.test(line)) pid = Number(line.slice(1));
    const port = line.startsWith("n") ? line.match(/:(\d+)$/) : null;
    if (pid && port) out.set(pid, [...(out.get(pid) ?? []), Number(port[1])]);
  }
  return out;
}

export type Children = ReadonlyMap<number, readonly ProcRow[]>;

export function childrenOf(procs: readonly ProcRow[]): Children {
  const children = new Map<number, ProcRow[]>();
  for (const p of procs) {
    children.set(p.ppid, [...(children.get(p.ppid) ?? []), p]);
  }
  return children;
}

function treeOf(root: ProcRow, children: Children): ProcRow[] {
  const out = [root];
  for (let i = 0; i < out.length && i < 4096; i++) {
    out.push(...(children.get(out[i].pid) ?? []));
  }
  return out;
}

export function probeTree(
  root: ProcRow,
  children: Children,
  listeners: ReadonlyMap<number, readonly number[]>,
  nowSec: number,
): ShellProbe {
  const members = treeOf(root, children);
  return {
    ports: members.flatMap((p) => listeners.get(p.pid) ?? []),
    headlessClient: members.some((p) =>
      p !== root && !listeners.has(p.pid) && /headless/i.test(p.command)
    ),
    startedAtSec: nowSec - root.etimeSec,
  };
}

/** Empty when `ps` fails. */
export async function readProcesses(): Promise<ProcRow[]> {
  const { code, stdout } = await run(
    "ps",
    ["-ww", "-A", "-o", "pid=,ppid=,etime=,ucomm=,command="],
  );
  return code === 0 ? parseProcRows(stdout) : [];
}

export async function readListeners(
  pids: readonly number[],
): Promise<Map<number, number[]>> {
  if (pids.length === 0) return new Map();
  // lsof exits 1 when nothing listens; the output is still the answer.
  const { stdout } = await run("lsof", [
    "-nP",
    "-a",
    "-iTCP",
    "-sTCP:LISTEN",
    "-p",
    pids.join(","),
    "-Fpn",
  ]);
  return parseListeners(stdout);
}

/** The pids among `roots` whose process tree is a server left for the user. */
export async function findServers(
  roots: readonly number[],
): Promise<number[]> {
  const procs = await readProcesses();
  const children = childrenOf(procs);
  const found = procs.filter((p) => roots.includes(p.pid));
  const listeners = await readListeners(
    found.flatMap((root) => treeOf(root, children).map((p) => p.pid)),
  );
  const nowSec = Math.floor(Date.now() / 1000);
  return found
    .filter((p) => leftForUser(probeTree(p, children, listeners, nowSec)))
    .map((p) => p.pid);
}
