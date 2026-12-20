// I/O shared by the pane-status writers that run as one process per hook
// event (claude-pane-status.ts, agy-pane-status.ts): the per-pane lock, the
// pane option read, the process table walk, and the JSONL log.

import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { run } from "../../agents/lib/proc.ts";
import { parsePsLine, type PsRow } from "./agent-presence.ts";

// --- Pane options ---

const ESCAPES: Record<string, string> = {
  n: "\n",
  t: "\t",
  r: "\r",
  e: "\x1b",
};

/**
 * `tmux show-options -p` prints `@key value`, with the value bare, in double
 * quotes (\" \$ \\ escaped), in single quotes, or with control characters
 * as \n / \t / \ooo. Read in one call instead of one `show -pv` per key; a
 * `display -p '#{@key}'` would also be one call but falls back to window,
 * session and server options of the same name.
 */
export function parseShowOptions(output: string): Map<string, string> {
  const options = new Map<string, string>();
  for (const line of output.split("\n")) {
    const space = line.indexOf(" ");
    if (space <= 0) continue;
    const raw = line.slice(space + 1);
    let value = "";
    let quote: "'" | '"' | null = null;
    for (let i = 0; i < raw.length; i++) {
      const c = raw[i];
      if (quote === "'") {
        if (c === "'") quote = null;
        else value += c;
      } else if (c === "\\" && i + 1 < raw.length) {
        const octal = raw.slice(i + 1, i + 4);
        if (/^[0-7]{3}$/.test(octal)) {
          value += String.fromCharCode(parseInt(octal, 8));
          i += 3;
        } else {
          value += ESCAPES[raw[i + 1]] ?? raw[i + 1];
          i += 1;
        }
      } else if (c === '"' || (c === "'" && quote === null)) {
        quote = quote === c ? null : c;
      } else {
        value += c;
      }
    }
    options.set(line.slice(0, space), value);
  }
  return options;
}

// A pane that has none of the options set prints nothing and exits 0; a
// non-zero exit with stderr is a real failure (pane gone, server down).
export async function readShowOptions(
  pane: string,
  label: string,
): Promise<string> {
  const { code, stdout, stderr } = await run(
    "tmux",
    ["show-options", "-p", "-t", pane],
  );
  if (code !== 0 && stderr.trim().length > 0) {
    console.error(`${label}: tmux show-options failed: ${stderr.trim()}`);
  }
  return stdout;
}

// --- Pane lock ---

// Hooks of parallel subagents run at once, and each reads the options,
// decides, and writes them back: unlocked, the later write undid the other's.
// tmux holds the lock as an option `set -o` will not overwrite, so taking it
// rides on the read and releasing it on the write; a lock file costs calls of
// its own, and a killed holder of `wait-for -L` keeps it locked for good.
// The key has no `@pane_` prefix, so nothing that lists the pane's state
// sees it.

// A holder is done in tens of milliseconds, a few hundred when it reads a
// transcript or probes processes. A holder a waiter has watched this long is
// stuck or a reused pid, and loses the lock.
const LOCK_WAIT_MS = 2000;
// How often a waiter checks whether the holder is still alive.
const LOCK_STALE_CHECK_MS = 200;
// Past this a waiter goes ahead unlocked: the lock keeps changing hands, so
// the pane is busy rather than stuck, and the hook must still end.
const LOCK_GIVE_UP_MS = 3 * LOCK_WAIT_MS;

export type LockResult = "held" | "timeout" | "unavailable";

export function lockReadArgs(
  key: string,
  pane: string,
  token: string,
): string[] {
  return [
    "set",
    "-p",
    "-o",
    "-t",
    pane,
    key,
    token,
    ";",
    "show-options",
    "-p",
    "-t",
    pane,
  ];
}

// Releases the lock only while `holder` still holds it: a holder whose lock
// a waiter broke must not release the next one's.
export function unlockArgs(
  key: string,
  pane: string,
  holder: string,
): string[] {
  return [
    "if-shell",
    "-t",
    pane,
    "-F",
    `#{==:#{${key}},${holder}}`,
    `set -t ${pane} -p -u ${key}`,
  ];
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === "EPERM";
  }
}

async function lockHolder(key: string, pane: string): Promise<string> {
  const { code, stdout } = await run(
    "tmux",
    ["show-options", "-p", "-v", "-t", pane, key],
  );
  const holder = stdout.trim();
  return code === 0 && /^\d+$/.test(holder) ? holder : "";
}

export interface LockArgs {
  key: string;
  pane: string;
  // Prefix of the message printed when the pane cannot be read.
  label: string;
}

/**
 * Takes the lock under this process's pid and returns the pane's
 * `show-options -p` output read in the same call. Without the lock (a gone
 * pane, a stopped server, or a wait past LOCK_GIVE_UP_MS) the options are
 * read plainly and the caller writes unlocked.
 */
export async function lockAndShowOptions(
  args: LockArgs,
): Promise<{ output: string; lock: LockResult; waitedMs: number }> {
  const { key, pane, label } = args;
  const start = Date.now();
  let nextCheckMs = LOCK_STALE_CHECK_MS;
  // The holder this waiter has watched, and since when. Breaking a live lock
  // on the total wait instead let waiters queued behind one slow holder
  // break each other's freshly taken locks in turn.
  let watched = { holder: "", sinceMs: 0 };
  for (;;) {
    const { code, stdout, stderr } = await run(
      "tmux",
      lockReadArgs(key, pane, String(process.pid)),
    );
    const waitedMs = Date.now() - start;
    if (code === 0) return { output: stdout, lock: "held", waitedMs };
    // A gone pane or a stopped server fails the same call; the plain read
    // reports it as it always has.
    if (!stderr.includes("already set")) {
      return {
        output: await readShowOptions(pane, label),
        lock: "unavailable",
        waitedMs,
      };
    }
    if (waitedMs >= LOCK_GIVE_UP_MS) {
      return {
        output: await readShowOptions(pane, label),
        lock: "timeout",
        waitedMs,
      };
    }
    if (waitedMs >= nextCheckMs) {
      nextCheckMs = waitedMs + LOCK_STALE_CHECK_MS;
      const holder = await lockHolder(key, pane);
      if (holder !== watched.holder) watched = { holder, sinceMs: waitedMs };
      // A hook killed while it held the lock (the agent's hook timeout)
      // leaves it set.
      if (
        holder &&
        (!processAlive(Number(holder)) ||
          waitedMs - watched.sinceMs >= LOCK_WAIT_MS)
      ) {
        await run("tmux", unlockArgs(key, pane, holder));
      }
    }
    await new Promise((r) => setTimeout(r, 5 + Math.random() * 15));
  }
}

// --- Process ancestry ---

/**
 * A parent lookup for `isEmbedded` that reads the whole process table with
 * one `ps`: a `ps -p` per ancestor cost a spawn per level on every hook.
 */
export function processTableParents(): (pid: number) => Promise<PsRow | null> {
  let table: Promise<Map<number, PsRow>> | undefined;
  return async (pid) => {
    table ??= run("ps", ["-A", "-o", "pid=,ppid=,comm="])
      .then(({ code, stdout }) => {
        const rows = new Map<number, PsRow>();
        if (code !== 0) return rows;
        for (const line of stdout.split("\n")) {
          const m = line.trim().match(/^(\d+)\s+(.+)$/);
          const row = m ? parsePsLine(m[2]) : null;
          if (m && row) rows.set(Number(m[1]), row);
        }
        return rows;
      })
      .catch(() => new Map<number, PsRow>());
    return (await table).get(pid) ?? null;
  };
}

// --- Log ---

const LOG_MAX_BYTES = 10 * 1024 * 1024;

/**
 * Appends one JSON line. Past LOG_MAX_BYTES the file moves to `.old`
 * (dropping the older one), so one prior segment is kept. Errors are
 * swallowed: a hook must not fail because its log cannot be written.
 */
export async function appendJsonlLog(
  path: string,
  record: unknown,
): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true });
    try {
      const info = await stat(path);
      if (info.size > LOG_MAX_BYTES) await rename(path, `${path}.old`);
    } catch {
      // No file yet: the append creates it.
    }
    await appendFile(path, JSON.stringify(record) + "\n");
  } catch {
    // Log destination unavailable.
  }
}
