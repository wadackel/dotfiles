#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null
// Merges one unit's PR for the /autopilot controller and records it in the ledger's Units row.
// Usage: merge-pr.ts --ledger <path> --unit <#> --method squash|merge|rebase
//          [--own-branch --worktree <the unit's worktree>] [--stack] [--delete-branch] [--surface]
//          [--no-wait] [--base <branch>] [--repo <owner/name>]
//        merge-pr.ts --verify --ledger <path> [--repo <owner/name>]
// Run from the repository's directory. Prints a RESULT block; exit 0 done/landed, 1 merged with
// something to look at, 2 refused before merging, 3 iterate (send ITERATE to the unit),
// 4 error (a command failed; the lines before it say how far it got).

import { createHash, randomBytes } from "node:crypto";
import {
  appendFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import {
  appearPoll,
  type Check,
  type Clock,
  deferredPoll,
  effectiveSettle,
  failing as failingChecks,
  finishPoll,
  type Gh,
  inspectLocalWorkflows,
  jittered,
  listChecks,
  type LocalWorkflows,
  parseStatusCheckRollup,
  pending,
  settleChecks,
  until as untilLimit,
} from "../../../../agents/lib/pr-checks.ts";
import { run } from "../../../../agents/lib/proc.ts";

export type { Gh };

export type Deps = Clock & {
  gh: Gh;
  workflows?: (repo: string) => Promise<LocalWorkflows>;
  /** Override lock directory root (defaults to ~/.cache/autopilot/locks). */
  lockDir?: string;
  /** Flush a `Pushed:` line immediately after git push so a timeout cannot hide it. */
  onPush?: (line: string) => void;
  /** Deterministic PRNG hook for polling jitter in tests (omit for Math.random). */
  random?: () => number;
};

export type Options = {
  ledger: string;
  unit: string;
  method: "squash" | "merge" | "rebase";
  /** The PR's branch is one this run created, so the script may rebase and push it. */
  ownBranch: boolean;
  worktree?: string;
  stack: boolean;
  deleteBranch: boolean;
  surface: boolean;
  /** Release the merge lock at mergedAt without blocking on post-merge workflow runs. */
  noWait?: boolean;
  repo?: string;
  /** The branch the PR must target; the repository's default branch when absent. */
  base?: string;
  /** The repository's directory, where the controller runs the script. */
  cwd: string;
};

export type VerifyOptions = {
  ledger: string;
  repo?: string;
  cwd: string;
};

export type Outcome = {
  result: "done" | "landed" | "merged" | "refused" | "iterate" | "error";
  lines: string[];
};

const SECOND = 1000;
const MINUTE = 60 * SECOND;
export const LIMITS = {
  poll: 20 * SECOND,
  checksAppear: 10 * MINUTE,
  checksFinish: 45 * MINUTE,
  checksSettle: 30 * SECOND,
  mergeable: 2 * MINUTE,
  runsAppear: 2 * MINUTE,
  runsFinish: 30 * MINUTE,
  runsSettle: 60 * SECOND,
};

class Stop extends Error {
  readonly result: "refused" | "iterate";
  constructor(result: "refused" | "iterate", message: string) {
    super(message);
    this.result = result;
  }
}

// ---- ledger ------------------------------------------------------------

export type UnitsRow = {
  lines: string[];
  index: number;
  header: string[];
  cells: string[];
};

const splitRow = (line: string) =>
  line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split(/(?<!\\)\|/)
    .map((c) => c.trim());

const joinRow = (cells: string[]) => `| ${cells.join(" | ")} |`;

export function findUnitsRow(text: string, unit: string): UnitsRow {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^##\s+Units\b/.test(l));
  if (start < 0) {
    throw new Stop("refused", "the ledger has no `## Units` section");
  }
  const headerAt = lines.findIndex((l, i) =>
    i > start && l.trim().startsWith("|")
  );
  if (headerAt < 0) {
    throw new Stop("refused", "the `## Units` section has no table");
  }
  const header = splitRow(lines[headerAt]!).map((h) => h.toLowerCase());
  for (
    let i = headerAt + 2;
    i < lines.length && lines[i]!.trim().startsWith("|");
    i++
  ) {
    const cells = splitRow(lines[i]!);
    if (cells[0] === unit) return { lines, index: i, header, cells };
  }
  throw new Stop("refused", `the Units table has no row whose # is ${unit}`);
}

function column(row: UnitsRow, name: string): number {
  const at = row.header.indexOf(name.toLowerCase());
  if (at < 0) {
    throw new Stop("refused", `the Units table has no \`${name}\` column`);
  }
  return at;
}

const cell = (row: UnitsRow, name: string) =>
  (row.cells[column(row, name)] ?? "").replace(/`/g, "");

export type MergeConditions = {
  pr: number;
  /** owner/name when the PR cell is a URL. */
  prRepo: string | null;
  reviewHead: string;
  allPassHead: string | null;
  /** True when the unit deferred PR check waiting to merge-pr (`none (CI deferred…)`). */
  deferredCi: boolean;
  /** The branch the unit reported, the first word of the Branch cell; null without the column. */
  branch: string | null;
};

// The merge conditions the controller recorded from the unit's report and the closing check.
export function readConditions(row: UnitsRow): MergeConditions {
  const prCell = cell(row, "PR");
  const url = prCell.match(/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/);
  const number = url ? null : prCell.match(/#(\d+)/);
  if (!url && !number) {
    throw new Stop("refused", "the PR cell holds no `#<number>` or PR URL");
  }
  const review = cell(row, "Review").match(/^PASS at ([0-9a-f]{7,40})\b/);
  if (!review) {
    throw new Stop("refused", "the Review cell does not read `PASS at <sha>`");
  }
  // Only the last verdict counts (`FINDINGS → CLEAR (check 2)`), and only one that
  // opens its segment, so `FINDINGS (check 1): unclear` is not read as a CLEAR.
  const verdict = cell(row, "Check").split("→").at(-1)!.trim();
  if (!/^(CLEAR \(check [12]|FINDINGS \(check 2)[)、,]/.test(verdict)) {
    throw new Stop(
      "refused",
      "the Check cell does not end in `CLEAR (check 1|2)` or `FINDINGS (check 2)`",
    );
  }
  const allPass = cell(row, "ALL_PASS head");
  const sha = allPass.match(/^([0-9a-f]{7,40})(?![0-9a-z])/);
  if (!sha && !/^none \(.+\)$/.test(allPass)) {
    throw new Stop(
      "refused",
      "the ALL_PASS head cell is neither a sha nor `none (<why>)`",
    );
  }
  // Seven hex digits can be matched by a crafted commit, so one of the two must be whole.
  if ((sha ? sha[1]! : review[1]!).length !== 40) {
    throw new Stop(
      "refused",
      sha
        ? "the ALL_PASS head cell must hold the full 40-character sha"
        : "with ALL_PASS head `none`, the Review cell must hold the full 40-character sha",
    );
  }
  const branchAt = row.header.indexOf("branch");
  return {
    pr: Number(url ? url[2] : number![1]),
    prRepo: url ? url[1]! : null,
    reviewHead: review[1]!,
    allPassHead: sha ? sha[1]! : null,
    deferredCi: !sha && /\bdeferred\b/i.test(allPass),
    branch: branchAt < 0
      ? null
      : (row.cells[branchAt] ?? "").replace(/`/g, "").split(/\s+/)[0] || null,
  };
}

const escapeCell = (value: string) =>
  value.replace(/\|/g, "\\|").replace(/\n/g, " ");

export function updateRow(
  row: UnitsRow,
  changes: { set?: Record<string, string>; appendVerified?: string },
): string {
  const cells = [...row.cells];
  for (const [name, value] of Object.entries(changes.set ?? {})) {
    cells[column(row, name)] = escapeCell(value);
  }
  if (changes.appendVerified) {
    const at = column(row, "Verified by");
    const was = cells[at] ?? "";
    const add = escapeCell(changes.appendVerified);
    if (!was.includes(add)) {
      cells[at] = was && was !== "-" && was !== "–" ? `${was}; ${add}` : add;
    }
  }
  const lines = [...row.lines];
  lines[row.index] = joinRow(cells);
  return lines.join("\n");
}

export function listUnitsRows(text: string): UnitsRow[] {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^##\s+Units\b/.test(l));
  if (start < 0) return [];
  const headerAt = lines.findIndex((l, i) =>
    i > start && l.trim().startsWith("|")
  );
  if (headerAt < 0) return [];
  const header = splitRow(lines[headerAt]!).map((h) => h.toLowerCase());
  const rows: UnitsRow[] = [];
  for (
    let i = headerAt + 2;
    i < lines.length && lines[i]!.trim().startsWith("|");
    i++
  ) {
    rows.push({ lines, index: i, header, cells: splitRow(lines[i]!) });
  }
  return rows;
}

const isPidAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

export type DirLockOptions = {
  timeoutMs: number;
  staleMs: number;
  heartbeatMs?: number;
  nonBlocking?: boolean;
  meta?: Record<string, unknown>;
  /** Return false while waiting to yield to higher-priority queued waiters. */
  canAcquire?: () => Promise<boolean>;
};

// Atomic mkdir lock with periodic mtime heartbeat and atomic rename-based stale takeover.
// Unlike file-unlink locks, two waiters racing on a dead holder cannot unlink a live successor,
// and timeout always fails closed instead of running unprotected.
export async function withDirLock<T>(
  lockDir: string,
  opts: DirLockOptions,
  fn: () => Promise<T>,
): Promise<T | null> {
  await mkdir(dirname(lockDir), { recursive: true, mode: 0o700 });
  const token = `${process.pid}:${randomBytes(6).toString("hex")}`;
  const ownerFile = join(lockDir, "owner.json");
  const heartbeatMs = opts.heartbeatMs ?? 2 * SECOND;
  let held = false;
  const deadline = Date.now() + opts.timeoutMs;
  for (;;) {
    if (opts.canAcquire && !(await opts.canAcquire())) {
      if (opts.nonBlocking) return null;
      if (Date.now() >= deadline) {
        throw new Error(`lock timeout after ${opts.timeoutMs}ms: ${lockDir}`);
      }
      await new Promise((r) => setTimeout(r, 40));
      continue;
    }
    try {
      await mkdir(lockDir, { mode: 0o700 });
      await writeFile(
        ownerFile,
        JSON.stringify({
          pid: process.pid,
          token,
          startedAt: Date.now(),
          ...(opts.meta ?? {}),
        }),
        { flag: "wx", mode: 0o600 },
      );
      held = true;
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let stale = false;
      try {
        const info = await stat(lockDir);
        const ageMs = Date.now() - info.mtimeMs;
        let pid = -1;
        try {
          const parsed = JSON.parse(await readFile(ownerFile, "utf8")) as {
            pid?: number;
          };
          pid = Number(parsed.pid);
        } catch {
          // A fresh lockdir may exist for a few ms before owner.json lands; do not evict it.
          if (ageMs < 2 * SECOND) {
            pid = process.pid;
          }
        }
        stale = !isPidAlive(pid) || ageMs > opts.staleMs;
      } catch {
        // Lock directory vanished between mkdir and stat; retry immediately.
        continue;
      }
      if (stale) {
        const graveyard = `${lockDir}.stale.${token}`;
        try {
          await rename(lockDir, graveyard);
          await rm(graveyard, { recursive: true, force: true }).catch(() => {});
          continue;
        } catch {
          // Another waiter won the atomic rename or the holder released cleanly.
        }
      }
      if (opts.nonBlocking) return null;
      if (Date.now() >= deadline) {
        throw new Error(`lock timeout after ${opts.timeoutMs}ms: ${lockDir}`);
      }
      await new Promise((r) => setTimeout(r, 30));
    }
  }

  const timer = setInterval(() => {
    const now = new Date();
    utimes(lockDir, now, now).catch(() => {});
  }, heartbeatMs);
  timer.unref?.();
  try {
    return await fn();
  } finally {
    clearInterval(timer);
    if (held) {
      try {
        const parsed = JSON.parse(await readFile(ownerFile, "utf8")) as {
          token?: string;
        };
        if (parsed.token === token) {
          await rm(lockDir, { recursive: true, force: true }).catch(() => {});
        }
      } catch {
        // Owner file already gone; avoid removing a directory owned by a successor.
      }
    }
  }
}

const shortHash = (value: string) =>
  createHash("sha256").update(value).digest("hex").slice(0, 12);

function lockRootOf(deps?: Pick<Deps, "lockDir">): string {
  return deps?.lockDir ?? process.env.AUTOPILOT_LOCK_DIR ??
    join(homedir(), ".cache", "autopilot", "locks");
}

// Coordinates read-modify-write between concurrent `ledger.ts` and `merge-pr.ts` runs.
export async function withLedgerLock<T>(
  path: string,
  fn: () => Promise<T>,
  timeoutMs = 15 * SECOND,
): Promise<T> {
  const result = await withDirLock(
    `${path}.lockdir`,
    { timeoutMs, staleMs: 20 * SECOND, heartbeatMs: 2 * SECOND },
    fn,
  );
  return result as T;
}

// FIFO-prioritized per-repo merge lock: rebased PRs enter with priority 0 ahead of fresh
// PRs (priority 1) so a rebased branch cannot starve behind newly arriving merges.
export async function withMergeLock<T>(
  lockRoot: string,
  repo: string,
  ticket: { unit: string; priority: number; readyAt: number; timeoutMs?: number },
  fn: () => Promise<T>,
): Promise<T> {
  const key = shortHash(repo.toLowerCase());
  const queueDir = join(lockRoot, `merge-${key}.queue`);
  const lockDir = join(lockRoot, `merge-${key}.lockdir`);
  await mkdir(queueDir, { recursive: true, mode: 0o700 });
  const prio = String(Math.max(0, Math.min(9, ticket.priority)));
  const ts = String(Math.max(0, Math.floor(ticket.readyAt))).padStart(15, "0");
  const id = `${prio}-${ts}-${randomBytes(4).toString("hex")}`;
  const ticketFile = join(queueDir, id);
  await writeFile(
    ticketFile,
    JSON.stringify({ pid: process.pid, unit: ticket.unit }),
    { flag: "wx", mode: 0o600 },
  );
  const canAcquire = async (): Promise<boolean> => {
    let entries: string[];
    try {
      entries = (await readdir(queueDir)).sort();
    } catch {
      return true;
    }
    for (const name of entries) {
      if (name === id) return true;
      if (name > id) return true;
      const p = join(queueDir, name);
      try {
        const body = JSON.parse(await readFile(p, "utf8")) as { pid?: number };
        if (!isPidAlive(Number(body.pid))) {
          await unlink(p).catch(() => {});
          continue;
        }
        return false;
      } catch {
        continue;
      }
    }
    return true;
  };
  try {
    const res = await withDirLock(
      lockDir,
      {
        timeoutMs: ticket.timeoutMs ?? 20 * MINUTE,
        staleMs: 30 * SECOND,
        heartbeatMs: 2 * SECOND,
        meta: { repo, unit: ticket.unit },
        canAcquire,
      },
      fn,
    );
    return res as T;
  } finally {
    await unlink(ticketFile).catch(() => {});
  }
}

const STRICT_TTL_MS = 6 * 60 * MINUTE;

async function isStrictUpToDate(
  lockRoot: string,
  repo: string,
): Promise<boolean> {
  const flag = join(lockRoot, `strict-${shortHash(repo.toLowerCase())}.flag`);
  try {
    const info = await stat(flag);
    if (Date.now() - info.mtimeMs <= STRICT_TTL_MS) return true;
    await unlink(flag).catch(() => {});
  } catch {
    // No strict-up-to-date marker recorded for this repo.
  }
  return false;
}

async function markStrictUpToDate(
  lockRoot: string,
  repo: string,
): Promise<void> {
  await mkdir(lockRoot, { recursive: true, mode: 0o700 });
  const flag = join(lockRoot, `strict-${shortHash(repo.toLowerCase())}.flag`);
  await writeFile(flag, `${Date.now()}\n`, { mode: 0o600 }).catch(() => {});
}

export type MergeEventKind =
  | "ci_wait_start"
  | "ci_settled"
  | "lock_wait_start"
  | "lock_acquired"
  | "rebased_pushed"
  | "merged"
  | "lock_released";

// Appends phase transitions to a sibling sidecar next to the ledger (outside ~/.cache/autopilot/<run>/,
// which cleanup deletes) so trace-metrics.ts can separate parallel CI wait from actual lock hold.
export async function appendMergeEvent(
  ledgerPath: string,
  event: {
    ts: number;
    unit: string;
    pr: number;
    event: MergeEventKind;
    detail?: string;
  },
): Promise<void> {
  const sidecar = `${ledgerPath}.merge-events.jsonl`;
  await appendFile(sidecar, `${JSON.stringify(event)}\n`, "utf8").catch(
    () => {},
  );
}

async function editLedger(
  path: string,
  unit: string,
  changes: Parameters<typeof updateRow>[1],
) {
  await withLedgerLock(path, async () => {
    const row = findUnitsRow(await readFile(path, "utf8"), unit);
    // A new name each time, created exclusively: a fixed one could already be a link elsewhere.
    const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(tmp, updateRow(row, changes), { flag: "wx" });
    await rename(tmp, path);
  });
}

// ---- git ---------------------------------------------------------------

const git = (cwd: string, args: string[], env?: Record<string, string>) =>
  run("git", ["-C", cwd, ...args], { env });

async function gitOut(cwd: string, args: string[]): Promise<string> {
  const r = await git(cwd, args);
  if (r.code !== 0) {
    throw new Error(`git ${args.join(" ")}: ${firstLine(r.stderr)}`);
  }
  return r.stdout.trim();
}

const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";
const short = (sha: string) => sha.slice(0, 7);
const sameSha = (a: string, b: string) =>
  a.length <= b.length ? b.startsWith(a) : a.startsWith(b);

// The change a branch makes, without what a rebase moves: context lines, line numbers, and
// the blob ids on `index` lines all shift when the base changes around an unchanged change.
export function changeOf(diff: string): string {
  return diff
    .split("\n")
    .filter((l) => !l.startsWith("index ") && !l.startsWith("@@"))
    .join("\n");
}

const diffArgs = (from: string, to: string) => [
  "diff",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--binary",
  "-U0",
  from,
  to,
];

export async function changeHash(
  cwd: string,
  from: string,
  to: string,
): Promise<string> {
  const body = changeOf(await gitOut(cwd, diffArgs(from, to)));
  return createHash("sha256").update(body).digest("hex").slice(0, 16);
}

// ---- gh ----------------------------------------------------------------

type PrView = {
  state: "OPEN" | "CLOSED" | "MERGED";
  mergeStateStatus: string;
  headRefOid: string;
  headRefName: string;
  baseRefName: string;
  isCrossRepository: boolean;
  author: { login: string } | null;
  mergeCommit: { oid: string } | null;
  reviewDecision?: string | null;
  statusCheckRollup?: unknown[];
};

type WorkflowRun = {
  workflowName: string;
  status: string;
  conclusion: string;
  url: string;
};

async function ghJson<T>(
  deps: Deps,
  args: string[],
  cwd?: string,
): Promise<T> {
  const r = await deps.gh(args, cwd ? { cwd } : undefined);
  try {
    return JSON.parse(r.stdout) as T;
  } catch {
    throw new Error(
      `gh ${args.slice(0, 2).join(" ")}: ${firstLine(r.stderr) || "no JSON"}`,
    );
  }
}

const viewPr = (deps: Deps, repo: string, pr: number, withChecks = false) =>
  ghJson<PrView>(deps, [
    "pr",
    "view",
    String(pr),
    "-R",
    repo,
    "--json",
    withChecks
      ? "state,mergeStateStatus,headRefOid,headRefName,baseRefName,isCrossRepository,author,mergeCommit,reviewDecision,statusCheckRollup"
      : "state,mergeStateStatus,headRefOid,headRefName,baseRefName,isCrossRepository,author,mergeCommit,reviewDecision",
  ]);

const failing = (checks: Check[]) => failingChecks(checks).map((c) => c.name);

const until = <T>(
  deps: Deps,
  limit: number,
  probe: () => Promise<T | undefined>,
) => untilLimit(deps, limit, probe, LIMITS.poll);

const sameSet = (a: string[], b: string[]) =>
  [...a].sort().join("\n") === [...b].sort().join("\n");

// Waits until the PR's head is `head` and its checks have all finished. While the PR still
// shows `previous`, the head `head` was pushed over, the wait goes on, since GitHub lags a
// push; any other head means someone else pushed, and the wait ends.
async function settledChecks(
  deps: Deps,
  repo: string,
  pr: number,
  head: string,
  previous?: string,
  wf?: LocalWorkflows,
  unlocked = false,
): Promise<Check[] | "none" | "timeout" | "moved"> {
  const { settle, minAgeBeforeSettle } = effectiveSettle(
    wf,
    LIMITS.checksSettle,
  );
  const pollBase = unlocked ? deferredPoll : finishPoll;
  const poll = deps.random ? jittered(pollBase, deps.random) : pollBase;
  const apPoll = deps.random ? jittered(appearPoll, deps.random) : appearPoll;
  const settled = await settleChecks(deps, {
    repo,
    pr,
    limits: {
      appear: LIMITS.checksAppear,
      finish: LIMITS.checksFinish,
      settle,
      minAgeBeforeSettle,
      appearPoll: apPoll,
      poll,
    },
    gate: async (phase) => {
      const view = await viewPr(deps, repo, pr, true);
      if (sameSha(head, view.headRefOid)) {
        return Array.isArray(view.statusCheckRollup)
          ? { checks: parseStatusCheckRollup(view.statusCheckRollup) }
          : "go";
      }
      const lagging = phase === "appear" && previous !== undefined &&
        sameSha(previous, view.headRefOid);
      return lagging ? "wait" : { stop: "moved" };
    },
  });
  if (settled.kind === "settled") return settled.checks;
  if (settled.kind === "stopped") return "moved";
  return settled.kind;
}

// ---- rebase ------------------------------------------------------------

// Why the PR's branch is not one this run created, or null when it is. Both the rebase and
// --delete-branch write to the branch, and the controller's flag alone is not enough.
async function notOwned(
  deps: Deps,
  opts: Options,
  view: PrView,
  branch: string | null,
): Promise<string | null> {
  if (!opts.ownBranch) {
    return "no --own-branch: the PR's branch is not one this run created";
  }
  if (view.isCrossRepository) return "the PR's branch is in another repository";
  if (branch !== view.headRefName) {
    return `the row's Branch ${
      branch ?? "(no column)"
    } is not the PR's branch ${view.headRefName}`;
  }
  const me = (await ghJson<{ login: string }>(deps, ["api", "user"])).login;
  if (view.author?.login !== me) {
    return `the PR was opened by ${
      view.author?.login ?? "unknown"
    }, not by ${me}, so its branch is not this run's`;
  }
  return null;
}

type RebaseInput = {
  opts: Options;
  repo: string;
  pr: number;
  view: PrView;
  branch: string | null;
  skipEmptyCheckGuard?: boolean;
  note: (line: string) => void;
};

type RebasePushed = {
  head: string;
  old: string;
  baseSha: string;
};

const FETCH_LOCK_ERR = /Unable to create .*\.lock|cannot lock ref|File exists/i;

async function gitFetchWithRetry(
  deps: Deps,
  wt: string,
  baseRef: string,
): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await git(wt, ["fetch", "--quiet", "origin", baseRef]);
    if (r.code === 0) return;
    if (attempt < 3 && FETCH_LOCK_ERR.test(r.stderr)) {
      await deps.sleep(500);
      continue;
    }
    throw new Error(`git fetch --quiet origin ${baseRef}: ${firstLine(r.stderr)}`);
  }
}

// Rebases the unit's own branch in its worktree when the change stays what was reviewed
// and pushes it, flushing the `Pushed:` line immediately before CI wait begins.
async function rebaseAndPushInWorktree(
  deps: Deps,
  { opts, repo, pr, view, branch, skipEmptyCheckGuard, note }: RebaseInput,
): Promise<RebasePushed> {
  const iterate = (why: string) => new Stop("iterate", why);
  if (opts.stack) throw iterate("a stack layer is rebased by its unit");
  const foreign = await notOwned(deps, opts, view, branch);
  if (foreign) throw iterate(foreign);
  if (!opts.worktree) {
    throw iterate("no --worktree given for the unit's worktree");
  }
  if (!skipEmptyCheckGuard && !(await listChecks(deps.gh, repo, pr)).length) {
    throw iterate("the PR has no checks to run on a rebased head");
  }
  const wt = opts.worktree;
  const old = view.headRefOid;
  const onBranch = await git(wt, ["symbolic-ref", "--short", "HEAD"]);
  if (onBranch.code !== 0 || onBranch.stdout.trim() !== view.headRefName) {
    throw iterate(`${wt} is not on ${view.headRefName}`);
  }
  if ((await gitOut(wt, ["rev-parse", "HEAD"])) !== old) {
    throw iterate(`${wt} is not at the PR's head ${short(old)}`);
  }
  if (await gitOut(wt, ["status", "--porcelain", "--untracked-files=no"])) {
    throw iterate(`${wt} has uncommitted changes`);
  }
  const pushArgs = [
    "push",
    "--quiet",
    `--force-with-lease=refs/heads/${view.headRefName}:${old}`,
    "origin",
    `HEAD:refs/heads/${view.headRefName}`,
  ];
  const base = `origin/${view.baseRefName}`;

  await gitFetchWithRetry(deps, wt, view.baseRefName);
  const forkPoint = await gitOut(wt, ["merge-base", old, base]);
  const before = changeOf(await gitOut(wt, diffArgs(forkPoint, old)));

  const rebase = await git(wt, ["rebase", "--quiet", base], {
    GIT_EDITOR: "true",
  });
  if (rebase.code !== 0) {
    const conflicted =
      (await git(wt, ["diff", "--name-only", "--diff-filter=U"])).stdout
        .trim()
        .split("\n")
        .filter(Boolean);
    await git(wt, ["rebase", "--abort"]);
    throw iterate(
      conflicted.length
        ? `the rebase conflicts in ${conflicted.join(", ")}`
        : `the rebase failed: ${firstLine(rebase.stderr)}`,
    );
  }
  const head = await gitOut(wt, ["rev-parse", "HEAD"]);
  const baseSha = await gitOut(wt, ["rev-parse", base]);
  const after = changeOf(await gitOut(wt, diffArgs(baseSha, head)));
  if (head === old || after !== before) {
    await gitOut(wt, ["reset", "--quiet", "--hard", old]);
    throw iterate(
      head === old
        ? "the rebase left the branch where it was"
        : "the rebased change differs from the reviewed one",
    );
  }
  const push = await git(wt, pushArgs);
  if (push.code !== 0) {
    await gitOut(wt, ["reset", "--quiet", "--hard", old]);
    throw iterate(`the push was refused: ${firstLine(push.stderr)}`);
  }
  const pushLine = `Pushed: ${short(old)} → ${short(head)}, rebased onto ${
    short(baseSha)
  } with the same change`;
  note(pushLine);
  deps.onPush?.(pushLine);
  await appendMergeEvent(opts.ledger, {
    ts: deps.now(),
    unit: opts.unit,
    pr,
    event: "rebased_pushed",
    detail: `${short(old)}->${short(head)}`,
  });
  return { head, old, baseSha };
}

async function waitRebasedChecks(
  deps: Deps,
  opts: Options,
  repo: string,
  pr: number,
  pushed: RebasePushed,
  unlocked: boolean,
): Promise<void> {
  const iterate = (why: string) => new Stop("iterate", why);
  const wf = deps.workflows ? await deps.workflows(repo) : undefined;
  await appendMergeEvent(opts.ledger, {
    ts: deps.now(),
    unit: opts.unit,
    pr,
    event: "ci_wait_start",
    detail: `rebased ${short(pushed.head)}`,
  });
  const checks = await settledChecks(
    deps,
    repo,
    pr,
    pushed.head,
    pushed.old,
    wf,
    unlocked,
  );
  await appendMergeEvent(opts.ledger, {
    ts: deps.now(),
    unit: opts.unit,
    pr,
    event: "ci_settled",
    detail: Array.isArray(checks) ? `n=${checks.length}` : checks,
  });
  if (checks === "none") throw iterate("no checks ran on the rebased head");
  if (checks === "moved") {
    throw iterate("the PR's head moved again after the rebased push");
  }
  if (checks === "timeout") {
    throw iterate("the rebased head's checks did not finish");
  }
  const failed = failing(checks);
  if (failed.length) {
    throw iterate(`checks failed on the rebased head: ${failed.join(", ")}`);
  }

  await editLedger(opts.ledger, opts.unit, {
    set: { Review: `PASS at ${pushed.head}`, "ALL_PASS head": pushed.head },
    appendVerified: `rebased by the controller ${short(pushed.old)} → ${
      short(pushed.head)
    } onto ${short(pushed.baseSha)}, same change, checks passed`,
  });
}

// ---- merge -------------------------------------------------------------

async function waitMergeable(
  deps: Deps,
  repo: string,
  pr: number,
): Promise<PrView> {
  let last = await viewPr(deps, repo, pr);
  await until(deps, LIMITS.mergeable, async () => {
    last = await viewPr(deps, repo, pr);
    return last.mergeStateStatus === "UNKNOWN" ? undefined : last;
  });
  return last;
}

const outOfDate = (text: string) =>
  /not up to date|out of date|behind/i.test(text);

function mergeArgs(opts: Options, repo: string, pr: number, head: string) {
  if (opts.stack) {
    return ["stack", "merge", String(pr), "--yes", `--${opts.method}`];
  }
  return [
    "pr",
    "merge",
    String(pr),
    "-R",
    repo,
    `--${opts.method}`,
    "--match-head-commit",
    head,
    ...(opts.deleteBranch ? ["--delete-branch"] : []),
  ];
}

type Expected = { head: string; base: string };

// Throws when the PR is no longer the one checked: its head or its base changed.
function samePr(view: PrView, expected: Expected, when: string) {
  if (view.headRefOid !== expected.head) {
    throw new Stop(
      "refused",
      `the PR's head moved to ${short(view.headRefOid)} ${when}`,
    );
  }
  if (view.baseRefName !== expected.base) {
    throw new Stop(
      "refused",
      `the PR's base changed to ${view.baseRefName} ${when}`,
    );
  }
}

async function mergeOnce(
  deps: Deps,
  opts: Options,
  repo: string,
  pr: number,
  expected: Expected,
) {
  const args = mergeArgs(opts, repo, pr, expected.head);
  if (opts.stack) {
    // `gh stack merge` takes no head to pin and no -R, so read the PR once more right
    // before, and check that the directory it runs in is the repository read.
    samePr(await viewPr(deps, repo, pr), expected, "before the merge");
    const here = (await ghJson<{ nameWithOwner: string }>(
      deps,
      ["repo", "view", "--json", "nameWithOwner"],
      opts.cwd,
    )).nameWithOwner;
    if (here.toLowerCase() !== repo.toLowerCase()) {
      throw new Stop(
        "refused",
        `gh stack merge would act on ${here}, not ${repo}`,
      );
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      const r = await deps.gh(args, { cwd: opts.cwd });
      if (
        r.code === 8 ||
        (r.code !== 0 && /stack file locked/i.test(r.stderr + r.stdout))
      ) {
        if (attempt < 3) {
          await deps.sleep(5 * SECOND);
          continue;
        }
      }
      return r;
    }
  }
  // From outside the repository, so --delete-branch removes only the remote branch: the
  // local one is checked out in the unit's worktree, where gh cannot delete it.
  return deps.gh(args, { cwd: tmpdir() });
}

const OK = new Set(["success", "skipped", "neutral"]);

type RunStatus = {
  runs: WorkflowRun[];
  finished: boolean;
  /** Cancelled workflows proven covered by a passing descendant run on `base`. */
  coveredBy: Map<string, string>;
};

const listRunsFor = (deps: Deps, repo: string, sha: string) =>
  ghJson<WorkflowRun[]>(deps, [
    "run",
    "list",
    "-R",
    repo,
    "--commit",
    sha,
    "-L",
    "50",
    "--json",
    "workflowName,status,conclusion,url",
  ]);

// Clears a `cancelled` workflow only when `base` is ahead of `sha` and a descendant commit
// in `(sha..base]` passed that same workflow; a global cancel by another branch never counts.
async function checkDescendantCoverage(
  deps: Deps,
  repo: string,
  sha: string,
  base: string,
  cancelledNames: string[],
): Promise<{ coveredBy: Map<string, string>; pendingNames: Set<string> }> {
  const coveredBy = new Map<string, string>();
  const pendingNames = new Set<string>();
  if (!cancelledNames.length || !base) return { coveredBy, pendingNames };
  let compare: { status?: string; commits?: { sha: string }[] };
  try {
    compare = await ghJson<{ status?: string; commits?: { sha: string }[] }>(
      deps,
      ["api", `repos/${repo}/compare/${sha}...${base}`],
    );
  } catch {
    return { coveredBy, pendingNames };
  }
  if (compare.status !== "ahead" || !compare.commits?.length) {
    return { coveredBy, pendingNames };
  }
  const want = new Set(cancelledNames);
  const descendants = [...compare.commits].reverse().slice(0, 10);
  for (const commit of descendants) {
    if (!want.size) break;
    let descRuns: WorkflowRun[];
    try {
      descRuns = await listRunsFor(deps, repo, commit.sha);
    } catch {
      continue;
    }
    for (const r of descRuns) {
      if (!want.has(r.workflowName)) continue;
      if (r.status === "completed" && OK.has(r.conclusion)) {
        coveredBy.set(r.workflowName, short(commit.sha));
        pendingNames.delete(r.workflowName);
        want.delete(r.workflowName);
      } else if (r.status !== "completed") {
        pendingNames.add(r.workflowName);
      }
    }
  }
  return { coveredBy, pendingNames };
}

function summarizeRuns(
  runs: WorkflowRun[],
  coveredBy: Map<string, string>,
): { summary: string; bad: WorkflowRun[] } {
  const summary = runs.length
    ? runs
      .map((r) => {
        if (r.status !== "completed") return `${r.workflowName} ${r.status}`;
        const cov = r.conclusion === "cancelled"
          ? coveredBy.get(r.workflowName)
          : undefined;
        return cov
          ? `${r.workflowName} cancelled (covered by ${cov})`
          : `${r.workflowName} ${r.conclusion}`;
      })
      .join(", ")
    : "none";
  const bad = runs.filter(
    (r) =>
      r.status === "completed" &&
      !OK.has(r.conclusion) &&
      !(r.conclusion === "cancelled" && coveredBy.has(r.workflowName)),
  );
  return { summary, bad };
}

async function runsOn(
  deps: Deps,
  repo: string,
  sha: string,
  base?: string,
  wf?: LocalWorkflows,
): Promise<RunStatus> {
  const list = () => listRunsFor(deps, repo, sha);
  const appearLimit = wf?.matchedRepo && !wf.hasPush && !wf.hasChained
    ? 15 * SECOND
    : LIMITS.runsAppear;
  const appeared = await untilLimit(deps, appearLimit, async () => {
    const runs = await list();
    return runs.length ? runs : undefined;
  }, appearPoll);
  if (!appeared) {
    return { runs: [] as WorkflowRun[], finished: true, coveredBy: new Map() };
  }
  const appearedAt = deps.now();
  const { settle, minAgeBeforeSettle } = effectiveSettle(wf, LIMITS.runsSettle);
  // A deploy that a workflow_run trigger starts appears only once the run before it ends.
  const key = (rs: WorkflowRun[]) =>
    rs.map((r) => `${r.url} ${r.status} ${r.conclusion}`);
  let lastCovered = new Map<string, string>();
  const done = await untilLimit(deps, LIMITS.runsFinish, async () => {
    const runs = await list();
    if (!runs.every((r) => r.status === "completed")) return undefined;
    const cancelled = runs
      .filter((r) => r.conclusion === "cancelled")
      .map((r) => r.workflowName);
    if (cancelled.length && base) {
      const cov = await checkDescendantCoverage(deps, repo, sha, base, cancelled);
      lastCovered = cov.coveredBy;
      if (cov.pendingNames.size > 0) return undefined;
    } else {
      lastCovered = new Map();
    }
    const waitMs = minAgeBeforeSettle > 0
      ? Math.max(settle, minAgeBeforeSettle - (deps.now() - appearedAt))
      : settle;
    await deps.sleep(waitMs);
    const again = await list();
    return sameSet(key(again), key(runs)) ? again : undefined;
  }, finishPoll);
  if (done) return { runs: done, finished: true, coveredBy: lastCovered };
  const finalRuns = await list();
  return { runs: finalRuns, finished: false, coveredBy: lastCovered };
}

async function harvestMergedRows(
  deps: Deps,
  ledgerPath: string,
  skipUnit: string,
  defaultRepo: string,
): Promise<{ lines: string[]; failed: boolean }> {
  const text = await readFile(ledgerPath, "utf8");
  const rows = listUnitsRows(text).filter((row) => {
    const unit = row.cells[0] ?? "";
    if (!unit || unit === skipUnit) return false;
    const stateAt = row.header.indexOf("state");
    return stateAt >= 0 && (row.cells[stateAt] ?? "").trim() === "merged";
  });
  const lines: string[] = [];
  let failed = false;
  for (const row of rows) {
    const unit = row.cells[0]!;
    const prCell = cell(row, "PR");
    const url = prCell.match(/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/);
    const num = url ? Number(url[2]) : Number(prCell.match(/#(\d+)/)?.[1] ?? 0);
    if (!num) continue;
    const repo = url ? url[1]! : defaultRepo;
    let view: PrView;
    try {
      view = await viewPr(deps, repo, num);
    } catch {
      continue;
    }
    const sha = view.mergeCommit?.oid;
    if (!sha) continue;
    let runs: WorkflowRun[];
    try {
      runs = await listRunsFor(deps, repo, sha);
    } catch {
      continue;
    }
    if (!runs.length || !runs.every((r) => r.status === "completed")) continue;
    const cancelled = runs
      .filter((r) => r.conclusion === "cancelled")
      .map((r) => r.workflowName);
    let coveredBy = new Map<string, string>();
    if (cancelled.length) {
      const cov = await checkDescendantCoverage(
        deps,
        repo,
        sha,
        view.baseRefName,
        cancelled,
      );
      if (cov.pendingNames.size > 0) continue;
      coveredBy = cov.coveredBy;
    }
    const { summary, bad } = summarizeRuns(runs, coveredBy);
    if (!bad.length) {
      await editLedger(ledgerPath, unit, {
        set: { State: "done" },
        appendVerified: `runs on ${short(sha)}: ${summary}`,
      });
      lines.push(`Harvested: unit ${unit} done (${summary})`);
    } else {
      const verified = cell(row, "Verified by");
      const entry = `runs on ${short(sha)}: ${summary}`;
      // Skip re-reporting a failure already recorded on an earlier harvest so one failed
      // post-merge run does not turn every subsequent PR merge into RESULT: merged.
      const alreadyReported = verified.includes(entry);
      if (!alreadyReported) {
        failed = true;
        await editLedger(ledgerPath, unit, {
          set: { State: "merged" },
          appendVerified: entry,
        });
        for (const r of bad) {
          lines.push(`Failed (unit ${unit}): ${r.workflowName} ${r.url}`);
        }
      }
    }
  }
  return { lines, failed };
}

export async function verifyMerged(
  opts: VerifyOptions,
  deps: Deps,
): Promise<Outcome> {
  const lines: string[] = [];
  try {
    const text = await readFile(opts.ledger, "utf8");
    const rows = listUnitsRows(text).filter((row) => {
      const stateAt = row.header.indexOf("state");
      return stateAt >= 0 && (row.cells[stateAt] ?? "").trim() === "merged";
    });
    if (!rows.length) {
      return {
        result: "done",
        lines: ["No merged units waiting for post-merge verification"],
      };
    }
    let defaultRepo = opts.repo ?? null;
    let anyFailed = false;
    const wfCache = new Map<string, LocalWorkflows | undefined>();
    for (const row of rows) {
      const unit = row.cells[0]!;
      const prCell = cell(row, "PR");
      const url = prCell.match(/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/);
      const num = url
        ? Number(url[2])
        : Number(prCell.match(/#(\d+)/)?.[1] ?? 0);
      if (!num) continue;
      if (!url && !defaultRepo) {
        defaultRepo = (await ghJson<{ nameWithOwner: string }>(deps, [
          "repo",
          "view",
          "--json",
          "nameWithOwner",
        ])).nameWithOwner;
      }
      const repo = url ? url[1]! : defaultRepo!;
      const view = await viewPr(deps, repo, num);
      const sha = view.mergeCommit?.oid;
      if (!sha) {
        anyFailed = true;
        lines.push(`Failed (unit ${unit}): #${num} has no merge commit`);
        continue;
      }
      if (!wfCache.has(repo)) {
        wfCache.set(
          repo,
          deps.workflows ? await deps.workflows(repo) : undefined,
        );
      }
      const { runs, finished, coveredBy } = await runsOn(
        deps,
        repo,
        sha,
        view.baseRefName,
        wfCache.get(repo),
      );
      const { summary, bad } = summarizeRuns(runs, coveredBy);
      const done = finished && !bad.length;
      await editLedger(opts.ledger, unit, {
        set: { State: done ? "done" : "merged" },
        appendVerified: `runs on ${short(sha)}: ${summary}`,
      });
      lines.push(
        `Unit ${unit} (${short(sha)}): ${summary}${
          finished ? "" : " (still running at the limit)"
        }`,
      );
      for (const r of bad) {
        lines.push(`Failed (unit ${unit}): ${r.workflowName} ${r.url}`);
      }
      if (!done) anyFailed = true;
    }
    return { result: anyFailed ? "merged" : "done", lines };
  } catch (e) {
    return {
      result: "error",
      lines: [...lines, `Why: ${e instanceof Error ? e.message : String(e)}`],
    };
  }
}

const MAX_REBASES = 3;

export async function mergePr(opts: Options, deps: Deps): Promise<Outcome> {
  const lines: string[] = [];
  const lockRoot = lockRootOf(deps);
  const unitLockDir = join(
    lockRoot,
    `unit-${shortHash(opts.ledger)}-${opts.unit}.lockdir`,
  );
  try {
    const outcome = await withDirLock<Outcome>(
      unitLockDir,
      {
        timeoutMs: 0,
        staleMs: 30 * SECOND,
        heartbeatMs: 2 * SECOND,
        nonBlocking: true,
        meta: { ledger: opts.ledger, unit: opts.unit },
      },
      async () => {
        const conditions = readConditions(
          findUnitsRow(await readFile(opts.ledger, "utf8"), opts.unit),
        );
        const { pr } = conditions;
        if (
          opts.repo && conditions.prRepo &&
          opts.repo.toLowerCase() !== conditions.prRepo.toLowerCase()
        ) {
          throw new Stop(
            "refused",
            `the PR cell is in ${conditions.prRepo}, not ${opts.repo}`,
          );
        }
        const repo = opts.repo ?? conditions.prRepo ??
          (await ghJson<{ nameWithOwner: string }>(deps, [
            "repo",
            "view",
            "--json",
            "nameWithOwner",
          ]))
            .nameWithOwner;

        const covered = (view: PrView, reviewHead: string, allPassHead: string | null) => {
          for (
            const [label, sha] of [
              ["Review head", reviewHead],
              ["ALL_PASS head", allPassHead],
            ] as const
          ) {
            if (sha && !sameSha(sha, view.headRefOid)) {
              throw new Stop(
                "refused",
                `${label} ${short(sha)} is not the PR's head ${
                  short(view.headRefOid)
                }`,
              );
            }
          }
        };

        let view = await viewPr(deps, repo, pr);
        if (view.state === "CLOSED") throw new Stop("refused", `#${pr} is closed`);
        covered(view, conditions.reviewHead, conditions.allPassHead);

        if (view.state === "OPEN") {
          // A base changed after the review would take the reviewed head somewhere else.
          const trunk = (await ghJson<{ defaultBranchRef: { name: string } }>(
            deps,
            ["repo", "view", repo, "--json", "defaultBranchRef"],
          )).defaultBranchRef.name;
          if (opts.stack && opts.base && opts.base !== trunk) {
            throw new Stop(
              "refused",
              "a stack merges from its bottom layer, which targets the default branch",
            );
          }
          const base = opts.base ?? trunk;
          if (view.baseRefName !== base) {
            if (opts.base && opts.base !== trunk && view.baseRefName === trunk) {
              throw new Stop(
                "iterate",
                `the PR's base moved from ${base} to ${trunk} after the parent layer merged`,
              );
            }
            throw new Stop(
              "refused",
              `the PR targets ${view.baseRefName}, not ${base}${
                opts.base ? "" : " (pass --base for another branch)"
              }`,
            );
          }
          const head = view.headRefOid;
          view = await waitMergeable(deps, repo, pr);
          samePr(view, { head, base }, "while waiting");
          if (opts.deleteBranch) {
            const foreign = await notOwned(deps, opts, view, conditions.branch);
            if (foreign) {
              throw new Stop("refused", `--delete-branch: ${foreign}`);
            }
          }

          let pinned = head;
          const wf = deps.workflows ? await deps.workflows(repo) : undefined;

          // Phase 1 (unlocked): wait for checks in parallel without holding the merge lock.
          // Already-DIRTY PRs skip initial CI wait so they rebase onto main before burning CI.
          if (view.mergeStateStatus !== "DIRTY") {
            if (conditions.deferredCi) {
              await appendMergeEvent(opts.ledger, {
                ts: deps.now(),
                unit: opts.unit,
                pr,
                event: "ci_wait_start",
                detail: short(head),
              });
              const settled = await settledChecks(
                deps,
                repo,
                pr,
                head,
                undefined,
                wf,
                true,
              );
              await appendMergeEvent(opts.ledger, {
                ts: deps.now(),
                unit: opts.unit,
                pr,
                event: "ci_settled",
                detail: Array.isArray(settled) ? `n=${settled.length}` : settled,
              });
              view = await viewPr(deps, repo, pr);
              samePr(view, { head, base }, "while waiting");
              if (settled === "none") {
                throw new Stop("refused", "no checks appeared for deferred CI");
              }
              if (settled === "moved") {
                throw new Stop("refused", "the PR's head moved while waiting");
              }
              if (settled === "timeout") {
                throw new Stop("iterate", "the PR's checks did not finish");
              }
              if (failing(settled).length) {
                throw new Stop(
                  "iterate",
                  `checks failed: ${failing(settled).join(", ")}`,
                );
              }
              if (view.reviewDecision === "CHANGES_REQUESTED") {
                throw new Stop("iterate", "PR has CHANGES_REQUESTED review");
              }
              await editLedger(opts.ledger, opts.unit, {
                set: { "ALL_PASS head": head },
                appendVerified: `deferred checks passed at ${short(head)}`,
              });
            } else {
              const checks = await listChecks(deps.gh, repo, pr);
              if (pending(checks).length) {
                await appendMergeEvent(opts.ledger, {
                  ts: deps.now(),
                  unit: opts.unit,
                  pr,
                  event: "ci_wait_start",
                  detail: short(head),
                });
                const settled = await settledChecks(
                  deps,
                  repo,
                  pr,
                  head,
                  undefined,
                  wf,
                  true,
                );
                await appendMergeEvent(opts.ledger, {
                  ts: deps.now(),
                  unit: opts.unit,
                  pr,
                  event: "ci_settled",
                  detail: Array.isArray(settled)
                    ? `n=${settled.length}`
                    : settled,
                });
                view = await viewPr(deps, repo, pr);
                samePr(view, { head, base }, "while waiting");
                if (settled === "none" || settled === "moved") {
                  throw new Stop(
                    "refused",
                    "the PR's head moved or its checks disappeared while waiting",
                  );
                }
                if (settled === "timeout") {
                  throw new Stop("refused", "the PR's checks did not finish");
                }
                if (failing(settled).length) {
                  throw new Stop(
                    "refused",
                    `checks failed: ${failing(settled).join(", ")}`,
                  );
                }
              } else if (failing(checks).length) {
                throw new Stop(
                  "refused",
                  `checks failed: ${failing(checks).join(", ")}`,
                );
              }
            }
          }

          // Phase 2 (per-repo merge lock): narrow critical section covering only final
          // validation, rebase if needed, gh pr merge, and writing State: merged.
          const readyAt = deps.now();
          let rebaseCount = 0;
          let priority = 1;
          for (;;) {
            await appendMergeEvent(opts.ledger, {
              ts: deps.now(),
              unit: opts.unit,
              pr,
              event: "lock_wait_start",
            });
            let pendingUnlockedRebase: RebasePushed | null = null;
            const lockedView = await withMergeLock<PrView | null>(
              lockRoot,
              repo,
              { unit: opts.unit, priority, readyAt },
              async () => {
                await appendMergeEvent(opts.ledger, {
                  ts: deps.now(),
                  unit: opts.unit,
                  pr,
                  event: "lock_acquired",
                });
                try {
                  // Re-validate ledger state under lock so a unit parked during CI wait never merges.
                  const freshRow = findUnitsRow(
                    await readFile(opts.ledger, "utf8"),
                    opts.unit,
                  );
                  const stateAt = freshRow.header.indexOf("state");
                  const freshState = stateAt >= 0
                    ? (freshRow.cells[stateAt] ?? "").trim()
                    : "";
                  if (freshState === "parked") {
                    throw new Stop(
                      "refused",
                      "the unit was parked while waiting to merge",
                    );
                  }
                  const freshCond = readConditions(freshRow);
                  view = await viewPr(deps, repo, pr);
                  if (view.state === "MERGED") return view;
                  if (view.state === "CLOSED") {
                    throw new Stop("refused", `#${pr} is closed`);
                  }
                  samePr(view, { head: pinned, base }, "before the merge");
                  covered(view, freshCond.reviewHead, freshCond.allPassHead);
                  if (view.mergeStateStatus === "UNKNOWN") {
                    view = await waitMergeable(deps, repo, pr);
                    samePr(view, { head: pinned, base }, "while waiting");
                  }
                  if (view.reviewDecision === "CHANGES_REQUESTED") {
                    throw new Stop("iterate", "PR has CHANGES_REQUESTED review");
                  }
                  const strict = await isStrictUpToDate(lockRoot, repo);
                  if (view.mergeStateStatus === "DIRTY") {
                    if (rebaseCount >= MAX_REBASES) {
                      throw new Stop(
                        "iterate",
                        `PR stayed DIRTY after ${MAX_REBASES} rebases`,
                      );
                    }
                    const pushed = await rebaseAndPushInWorktree(deps, {
                      opts,
                      repo,
                      pr,
                      view,
                      branch: conditions.branch,
                      skipEmptyCheckGuard: Boolean(
                        conditions.deferredCi && wf?.matchedRepo,
                      ),
                      note: (line) => lines.push(line),
                    });
                    pinned = pushed.head;
                    rebaseCount++;
                    if (!strict) {
                      pendingUnlockedRebase = pushed;
                      return null;
                    }
                    await waitRebasedChecks(deps, opts, repo, pr, pushed, false);
                    view = await viewPr(deps, repo, pr);
                    samePr(view, { head: pinned, base }, "after rebase");
                    if (view.reviewDecision === "CHANGES_REQUESTED") {
                      throw new Stop("iterate", "PR has CHANGES_REQUESTED review");
                    }
                  }

                  let merged = await mergeOnce(deps, opts, repo, pr, {
                    head: pinned,
                    base,
                  });
                  if (
                    merged.code !== 0 &&
                    outOfDate(merged.stderr + merged.stdout)
                  ) {
                    if (rebaseCount >= MAX_REBASES) {
                      throw new Stop(
                        "iterate",
                        `PR stayed out of date after ${MAX_REBASES} rebases`,
                      );
                    }
                    await markStrictUpToDate(lockRoot, repo);
                    const pushed = await rebaseAndPushInWorktree(deps, {
                      opts,
                      repo,
                      pr,
                      view,
                      branch: conditions.branch,
                      skipEmptyCheckGuard: Boolean(
                        conditions.deferredCi && wf?.matchedRepo,
                      ),
                      note: (line) => lines.push(line),
                    });
                    pinned = pushed.head;
                    rebaseCount++;
                    // Hold lock across rebased CI once strict up-to-date is detected so parallel
                    // PRs do not all rebase onto the same base and cause an O(N^2) CI storm.
                    await waitRebasedChecks(deps, opts, repo, pr, pushed, false);
                    view = await viewPr(deps, repo, pr);
                    samePr(view, { head: pinned, base }, "after rebase");
                    if (view.reviewDecision === "CHANGES_REQUESTED") {
                      throw new Stop("iterate", "PR has CHANGES_REQUESTED review");
                    }
                    merged = await mergeOnce(deps, opts, repo, pr, {
                      head: pinned,
                      base,
                    });
                  }
                  // A lost response can hide a merge that happened, so a failure counts only once
                  // GitHub shows the PR still open.
                  if (
                    merged.code !== 0 &&
                    (await viewPr(deps, repo, pr)).state !== "MERGED"
                  ) {
                    throw new Stop(
                      "refused",
                      `the merge failed: ${
                        firstLine(merged.stderr || merged.stdout)
                      }`,
                    );
                  }
                  view = (await until(deps, LIMITS.mergeable, async () => {
                    const v = await viewPr(deps, repo, pr);
                    return v.state === "MERGED" && v.mergeCommit ? v : undefined;
                  })) ?? (await viewPr(deps, repo, pr));
                  if (view.state !== "MERGED") {
                    throw new Error(
                      `the merge command succeeded but #${pr} is ${view.state}`,
                    );
                  }
                  if (view.headRefOid !== pinned || view.baseRefName !== base) {
                    throw new Error(
                      `#${pr} was merged at ${
                        short(view.headRefOid)
                      } into ${view.baseRefName}, not at the checked ${
                        short(pinned)
                      } into ${base}`,
                    );
                  }
                  const sha = view.mergeCommit?.oid;
                  if (!sha) {
                    throw new Error(`#${pr} is merged but has no merge commit`);
                  }
                  await editLedger(opts.ledger, opts.unit, {
                    set: { State: "merged" },
                    appendVerified: `merged ${short(sha)}`,
                  });
                  await appendMergeEvent(opts.ledger, {
                    ts: deps.now(),
                    unit: opts.unit,
                    pr,
                    event: "merged",
                    detail: short(sha),
                  });
                  return view;
                } finally {
                  await appendMergeEvent(opts.ledger, {
                    ts: deps.now(),
                    unit: opts.unit,
                    pr,
                    event: "lock_released",
                  });
                }
              },
            );
            if (pendingUnlockedRebase) {
              await waitRebasedChecks(
                deps,
                opts,
                repo,
                pr,
                pendingUnlockedRebase,
                true,
              );
              priority = 0;
              continue;
            }
            if (lockedView) view = lockedView;
            break;
          }
        } else {
          const sha = view.mergeCommit?.oid;
          if (!sha) throw new Error(`#${pr} is merged but has no merge commit`);
          await editLedger(opts.ledger, opts.unit, {
            set: { State: "merged" },
            appendVerified: `merged ${short(sha)}`,
          });
        }

        const sha = view.mergeCommit?.oid;
        if (!sha) throw new Error(`#${pr} is merged but has no merge commit`);
        lines.unshift(`PR: #${pr} merged as ${short(sha)}`);

        // Phase 3 (unlocked): harvest prior rows under a non-blocking try-lock, or wait on --surface.
        if (opts.noWait && !opts.surface) {
          const harvestLock = join(
            lockRoot,
            `harvest-${shortHash(opts.ledger)}.lockdir`,
          );
          const harvest = await withDirLock(
            harvestLock,
            {
              timeoutMs: 0,
              staleMs: 2 * MINUTE,
              heartbeatMs: 2 * SECOND,
              nonBlocking: true,
              meta: { unit: opts.unit },
            },
            () => harvestMergedRows(deps, opts.ledger, opts.unit, repo),
          );
          if (harvest) lines.push(...harvest.lines);
          lines.push(
            `Ledger: unit ${opts.unit} merged (post-merge runs deferred to --verify)`,
          );
          return { result: harvest?.failed ? "merged" : "landed", lines };
        }

        const wf = deps.workflows ? await deps.workflows(repo) : undefined;
        const { runs, finished, coveredBy } = await runsOn(
          deps,
          repo,
          sha,
          view.baseRefName,
          wf,
        );
        const { summary, bad } = summarizeRuns(runs, coveredBy);
        lines.push(
          `Runs on ${short(sha)}: ${summary}${
            finished ? "" : " (still running at the limit)"
          }`,
        );
        for (const r of bad) lines.push(`Failed: ${r.workflowName} ${r.url}`);
        const done = finished && !bad.length && !opts.surface;
        await editLedger(opts.ledger, opts.unit, {
          set: { State: done ? "done" : "merged" },
          appendVerified: `runs on ${short(sha)}: ${summary}`,
        });
        lines.push(
          done
            ? `Ledger: unit ${opts.unit} done`
            : `Ledger: unit ${opts.unit} merged; ${
              opts.surface && finished && !bad.length
                ? "check the page or artifact, then mark it done"
                : "look at the runs before marking it done"
            }`,
        );
        return { result: done ? "done" : "merged", lines };
      },
    );
    if (outcome === null) {
      throw new Stop(
        "refused",
        `another merge-pr.ts is already running for unit ${opts.unit}`,
      );
    }
    return outcome;
  } catch (e) {
    if (e instanceof Stop) {
      return { result: e.result, lines: [...lines, `Why: ${e.message}`] };
    }
    return {
      result: "error",
      lines: [...lines, `Why: ${e instanceof Error ? e.message : String(e)}`],
    };
  }
}

// ---- cli ---------------------------------------------------------------

const EXIT = {
  done: 0,
  landed: 0,
  merged: 1,
  refused: 2,
  iterate: 3,
  error: 4,
} as const;
const USAGE =
  "usage: merge-pr.ts --ledger <path> --unit <#> --method squash|merge|rebase [--own-branch --worktree <path>] [--stack] [--delete-branch] [--surface] [--no-wait] [--base <branch>] [--repo <owner/name>]\n       merge-pr.ts --verify --ledger <path> [--repo <owner/name>]";

function readArgs() {
  return parseArgs({
    options: {
      ledger: { type: "string" },
      unit: { type: "string" },
      method: { type: "string" },
      worktree: { type: "string" },
      "own-branch": { type: "boolean", default: false },
      stack: { type: "boolean", default: false },
      "delete-branch": { type: "boolean", default: false },
      surface: { type: "boolean", default: false },
      "no-wait": { type: "boolean", default: false },
      verify: { type: "boolean", default: false },
      repo: { type: "string" },
      base: { type: "string" },
    },
  }).values;
}

async function main() {
  let values: ReturnType<typeof readArgs>;
  try {
    values = readArgs();
  } catch (e) {
    console.error(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    process.exit(EXIT.refused);
  }
  const deps: Deps = {
    gh: (args, o) => run("gh", args, { cwd: o?.cwd }),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    workflows: (repo) => inspectLocalWorkflows(process.cwd(), repo),
    onPush: (line) => {
      process.stderr.write(`${line}\n`);
    },
    random: () => Math.random(),
  };
  if (values.verify) {
    if (!values.ledger) {
      console.error(USAGE);
      process.exit(EXIT.refused);
    }
    const outcome = await verifyMerged(
      { ledger: values.ledger, repo: values.repo, cwd: process.cwd() },
      deps,
    );
    console.log([`RESULT: ${outcome.result}`, ...outcome.lines].join("\n"));
    process.exit(EXIT[outcome.result]);
  }
  const method = values.method;
  if (
    !values.ledger || !values.unit ||
    (method !== "squash" && method !== "merge" && method !== "rebase")
  ) {
    console.error(USAGE);
    process.exit(EXIT.refused);
  }
  const outcome = await mergePr(
    {
      ledger: values.ledger,
      unit: values.unit,
      method,
      ownBranch: values["own-branch"],
      worktree: values.worktree,
      stack: values.stack,
      deleteBranch: values["delete-branch"],
      surface: values.surface,
      noWait: values["no-wait"],
      repo: values.repo,
      base: values.base,
      cwd: process.cwd(),
    },
    deps,
  );
  console.log([`RESULT: ${outcome.result}`, ...outcome.lines].join("\n"));
  process.exit(EXIT[outcome.result]);
}

if (import.meta.main) await main();
