// Finds the tmux pane that shows a background session.
//
// `←` moves a Claude session to a process under the Claude daemon, whose
// hooks run without TMUX_PANE. The pane keeps the client it was started with,
// and Claude Code's registry (<config>/sessions/<pid>.json) links the two: the
// client's entry holds `parkedJobId` and its pane, the session's `jobId`.

import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { run } from "../../agents/lib/proc.ts";
import type { PsRow } from "../../tmux/shared/agent-presence.ts";

export interface SessionEntry {
  pid: number;
  sessionId: string;
  jobId: string;
  parkedJobId: string;
  // `<session>:<window id>.<pane id>`, as in `0:@4.%4`.
  tmux: string;
}

export function parseSessionEntry(raw: string): SessionEntry | null {
  let entry: unknown;
  try {
    entry = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!entry || typeof entry !== "object") return null;
  const e = entry as Record<string, unknown>;
  const str = (v: unknown) => typeof v === "string" ? v : "";
  if (typeof e.pid !== "number") return null;
  return {
    pid: e.pid,
    sessionId: str(e.sessionId),
    jobId: str(e.jobId),
    parkedJobId: str(e.parkedJobId),
    tmux: str(e.tmux),
  };
}

/** The clients parked on the job, with the panes they run in. */
export function parkedClients(
  entries: readonly SessionEntry[],
  jobId: string,
): Array<{ pid: number; pane: string }> {
  if (!jobId) return [];
  return entries.flatMap((e) => {
    const pane = e.parkedJobId === jobId ? /\.(%\d+)$/.exec(e.tmux)?.[1] : null;
    return pane ? [{ pid: e.pid, pane }] : [];
  });
}

async function readEntries(dir: string): Promise<SessionEntry[]> {
  const names = await readdir(dir).catch(() => []);
  const entries = await Promise.all(
    names.filter((n) => /^\d+\.json$/.test(n)).map((n) =>
      readFile(join(dir, n), "utf8").then(parseSessionEntry, () => null)
    ),
  );
  return entries.filter((e) => e !== null);
}

export interface BackgroundPane {
  pane: string;
  // The session the job runs now, "" once it stopped: its SessionEnd fires
  // after its entry is gone. A `claude -p` the job runs inherits its
  // CLAUDE_JOB_DIR, so a hook compares this with its own session.
  sessionId: string;
}

/** The pane that shows the background session of `jobDir`, or null. */
export async function backgroundSessionPane(
  jobDir: string,
  getRow: (pid: number) => Promise<PsRow | null>,
): Promise<BackgroundPane | null> {
  const jobId = basename(jobDir);
  const entries = await readEntries(join(dirname(dirname(jobDir)), "sessions"));
  const sessionId = entries.find((e) => e.jobId === jobId)?.sessionId ?? "";
  for (const c of parkedClients(entries, jobId)) {
    // A killed client leaves its entry behind, and a client on another tmux
    // server names a pane id this one uses for something else.
    const { code, stdout } = await run(
      "tmux",
      ["display-message", "-p", "-t", c.pane, "#{pane_pid}"],
    );
    const panePid = Number(stdout.trim());
    if (code !== 0 || !(panePid > 0)) continue;
    let pid = c.pid;
    for (let i = 0; i < 32 && pid > 1; i++) {
      if (pid === panePid) return { pane: c.pane, sessionId };
      pid = (await getRow(pid))?.ppid ?? 0;
    }
  }
  return null;
}
