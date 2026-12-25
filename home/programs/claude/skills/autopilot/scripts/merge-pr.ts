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
import { readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { parseArgs } from "node:util";
import {
  appearPoll,
  type Check,
  type Clock,
  effectiveSettle,
  failing as failingChecks,
  finishPoll,
  type Gh,
  inspectLocalWorkflows,
  listChecks,
  type LocalWorkflows,
  pending,
  settleChecks,
  until as untilLimit,
} from "../../../../agents/lib/pr-checks.ts";
import { run } from "../../../../agents/lib/proc.ts";

export type { Gh };

export type Deps = Clock & {
  gh: Gh;
  workflows?: (repo: string) => Promise<LocalWorkflows>;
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

// Coordinates read-modify-write between concurrent `ledger.ts` and `merge-pr.ts` runs.
// A dead PID or a lock older than 10s is broken so a crashed writer cannot stall a run.
export async function withLedgerLock<T>(
  path: string,
  fn: () => Promise<T>,
): Promise<T> {
  const lock = `${path}.lock`;
  const token = `${process.pid}:${randomBytes(4).toString("hex")}`;
  let held = false;
  const deadline = Date.now() + 15 * SECOND;
  while (Date.now() < deadline) {
    try {
      await writeFile(lock, token, { flag: "wx" });
      held = true;
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        const [body, info] = await Promise.all([
          readFile(lock, "utf8"),
          stat(lock),
        ]);
        const pid = Number(body.split(":")[0]);
        if (!isPidAlive(pid) || Date.now() - info.mtimeMs > 10 * SECOND) {
          await unlink(lock).catch(() => {});
          continue;
        }
      } catch {
        continue;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  try {
    return await fn();
  } finally {
    if (held) {
      const cur = await readFile(lock, "utf8").catch(() => "");
      if (cur === token) await unlink(lock).catch(() => {});
    }
  }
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

const viewPr = (deps: Deps, repo: string, pr: number) =>
  ghJson<PrView>(deps, [
    "pr",
    "view",
    String(pr),
    "-R",
    repo,
    "--json",
    "state,mergeStateStatus,headRefOid,headRefName,baseRefName,isCrossRepository,author,mergeCommit,reviewDecision",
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
): Promise<Check[] | "none" | "timeout" | "moved"> {
  const { settle, minAgeBeforeSettle } = effectiveSettle(
    wf,
    LIMITS.checksSettle,
  );
  const settled = await settleChecks(deps, {
    repo,
    pr,
    limits: {
      appear: LIMITS.checksAppear,
      finish: LIMITS.checksFinish,
      settle,
      minAgeBeforeSettle,
      appearPoll,
      poll: finishPoll,
    },
    gate: async (phase) => {
      const view = await viewPr(deps, repo, pr);
      if (sameSha(head, view.headRefOid)) return "go";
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
  note: (line: string) => void;
};

// Rebases the unit's own branch in its worktree when the change stays what was reviewed,
// pushes it, and waits for its checks. Anything else is the unit's to do, so it throws
// `iterate` with the worktree and the PR left as they were, unless the push already happened.
async function rebaseInWorktree(
  deps: Deps,
  { opts, repo, pr, view, branch, note }: RebaseInput,
) {
  const iterate = (why: string) => new Stop("iterate", why);
  if (opts.stack) throw iterate("a stack layer is rebased by its unit");
  const foreign = await notOwned(deps, opts, view, branch);
  if (foreign) throw iterate(foreign);
  if (!opts.worktree) {
    throw iterate("no --worktree given for the unit's worktree");
  }
  if (!(await listChecks(deps.gh, repo, pr)).length) {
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

  await gitOut(wt, ["fetch", "--quiet", "origin", view.baseRefName]);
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
  note(
    `Pushed: ${short(old)} → ${short(head)}, rebased onto ${
      short(baseSha)
    } with the same change`,
  );

  const wf = deps.workflows ? await deps.workflows(repo) : undefined;
  const checks = await settledChecks(deps, repo, pr, head, old, wf);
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
    set: { Review: `PASS at ${head}`, "ALL_PASS head": head },
    appendVerified: `rebased by the controller ${short(old)} → ${
      short(head)
    } onto ${short(baseSha)}, same change, checks passed`,
  });
  return head;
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
    return deps.gh(args, { cwd: opts.cwd });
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
      failed = true;
      await editLedger(ledgerPath, unit, {
        set: { State: "merged" },
        appendVerified: `runs on ${short(sha)}: ${summary}`,
      });
      for (const r of bad) {
        lines.push(`Failed (unit ${unit}): ${r.workflowName} ${r.url}`);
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

export async function mergePr(opts: Options, deps: Deps): Promise<Outcome> {
  const lines: string[] = [];
  try {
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

    const covered = (view: PrView) => {
      for (
        const [label, sha] of [
          ["Review head", conditions.reviewHead],
          ["ALL_PASS head", conditions.allPassHead],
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
    covered(view);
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
      const rebase = async () => {
        pinned = await rebaseInWorktree(deps, {
          opts,
          repo,
          pr,
          view,
          branch: conditions.branch,
          note: (line) => lines.push(line),
        });
      };
      if (view.mergeStateStatus === "DIRTY") {
        await rebase();
      } else if (conditions.deferredCi) {
        // Deferred CI must wait for checks to appear even when listChecks starts empty,
        // so a fast controller hand-off cannot merge before workflows register.
        const wf = deps.workflows ? await deps.workflows(repo) : undefined;
        const settled = await settledChecks(
          deps,
          repo,
          pr,
          head,
          undefined,
          wf,
        );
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
          const wf = deps.workflows ? await deps.workflows(repo) : undefined;
          const settled = await settledChecks(
            deps,
            repo,
            pr,
            head,
            undefined,
            wf,
          );
          samePr(await viewPr(deps, repo, pr), { head, base }, "while waiting");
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
      let merged = await mergeOnce(deps, opts, repo, pr, {
        head: pinned,
        base,
      });
      if (
        merged.code !== 0 && pinned === head &&
        outOfDate(merged.stderr + merged.stdout)
      ) {
        await rebase();
        merged = await mergeOnce(deps, opts, repo, pr, { head: pinned, base });
      }
      // A lost response can hide a merge that happened, so a failure counts only once
      // GitHub shows the PR still open.
      if (
        merged.code !== 0 && (await viewPr(deps, repo, pr)).state !== "MERGED"
      ) {
        throw new Stop(
          "refused",
          `the merge failed: ${firstLine(merged.stderr || merged.stdout)}`,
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
    }

    const sha = view.mergeCommit?.oid;
    if (!sha) throw new Error(`#${pr} is merged but has no merge commit`);
    lines.unshift(`PR: #${pr} merged as ${short(sha)}`);
    await editLedger(opts.ledger, opts.unit, {
      set: { State: "merged" },
      appendVerified: `merged ${short(sha)}`,
    });

    if (opts.noWait && !opts.surface) {
      const harvest = await harvestMergedRows(
        deps,
        opts.ledger,
        opts.unit,
        repo,
      );
      lines.push(...harvest.lines);
      lines.push(
        `Ledger: unit ${opts.unit} merged (post-merge runs deferred to --verify)`,
      );
      return { result: harvest.failed ? "merged" : "landed", lines };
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
