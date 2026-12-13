#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null
// Merges one unit's PR for the /autopilot controller and records it in the ledger's Units row.
// Usage: merge-pr.ts --ledger <path> --unit <#> --method squash|merge|rebase
//          [--own-branch --worktree <the unit's worktree>] [--stack] [--delete-branch] [--surface]
//          [--base <branch>] [--repo <owner/name>]
// Run from the repository's directory. Prints a RESULT block; exit 0 done, 1 merged with
// something to look at, 2 refused before merging, 3 iterate (send ITERATE to the unit),
// 4 error (a command failed; the lines before it say how far it got).

import { randomBytes } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { run, type RunResult } from "../../../../agents/lib/proc.ts";

export type Gh = (
  args: string[],
  opts?: { cwd?: string },
) => Promise<RunResult>;

export type Deps = {
  gh: Gh;
  /** The refusal message bash-policy gives `command` run in `cwd`, or null when it passes. */
  policy: (command: string, cwd: string) => Promise<string | null>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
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
  repo?: string;
  /** The branch the PR must target; the repository's default branch when absent. */
  base?: string;
  /** The repository's directory, where the controller runs the script. */
  cwd: string;
};

export type Outcome = {
  result: "done" | "merged" | "refused" | "iterate" | "error";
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

async function editLedger(
  path: string,
  unit: string,
  changes: Parameters<typeof updateRow>[1],
) {
  // Read and write back in one step: the controller edits the same file while this runs.
  const row = findUnitsRow(await readFile(path, "utf8"), unit);
  // A new name each time, created exclusively: a fixed one could already be a link elsewhere.
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(tmp, updateRow(row, changes), { flag: "wx" });
  await rename(tmp, path);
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
};

type Check = { name: string; bucket: string };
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
    "state,mergeStateStatus,headRefOid,headRefName,baseRefName,isCrossRepository,author,mergeCommit",
  ]);

// `gh pr checks` exits 8 while checks are pending and 1 when one failed, with the JSON on
// stdout either way; a PR with no checks gets only a message on stderr.
async function listChecks(
  deps: Deps,
  repo: string,
  pr: number,
): Promise<Check[]> {
  const r = await deps.gh([
    "pr",
    "checks",
    String(pr),
    "-R",
    repo,
    "--json",
    "name,bucket",
  ]);
  if (r.stdout.trim()) return JSON.parse(r.stdout) as Check[];
  if (/no checks reported/i.test(r.stderr)) return [];
  throw new Error(`gh pr checks: ${firstLine(r.stderr) || `exit ${r.code}`}`);
}

const failing = (checks: Check[]) =>
  checks.filter((c) => c.bucket === "fail" || c.bucket === "cancel").map((c) =>
    c.name
  );
const pending = (checks: Check[]) =>
  checks.filter((c) => c.bucket === "pending");

// Polls `probe` until it returns a value or `limit` passes. A probe that throws is tried
// again, because one failed gh call in a 45-minute wait should not end the wait; the error
// is thrown only when it is still failing at the limit.
async function until<T>(
  deps: Deps,
  limit: number,
  probe: () => Promise<T | undefined>,
): Promise<T | undefined> {
  const end = deps.now() + limit;
  for (;;) {
    let got: T | undefined;
    let failed: unknown = null;
    try {
      got = await probe();
    } catch (e) {
      failed = e;
    }
    if (got !== undefined) return got;
    if (deps.now() >= end) {
      if (failed) throw failed;
      return undefined;
    }
    await deps.sleep(LIMITS.poll);
  }
}

const sameSet = (a: string[], b: string[]) =>
  [...a].sort().join("\n") === [...b].sort().join("\n");

// Waits until the PR's head is `head` and its checks have all finished and stayed the same
// for a short while, since a workflow that another one starts appears only after the first.
async function settledChecks(
  deps: Deps,
  repo: string,
  pr: number,
  head: string,
): Promise<Check[] | "none" | "timeout"> {
  const appeared = await until(deps, LIMITS.checksAppear, async () => {
    const view = await viewPr(deps, repo, pr);
    if (!sameSha(head, view.headRefOid)) return undefined;
    const checks = await listChecks(deps, repo, pr);
    return checks.length ? checks : undefined;
  });
  if (!appeared) return "none";
  const key = (cs: Check[]) => cs.map((c) => `${c.name}=${c.bucket}`);
  const finished = await until(deps, LIMITS.checksFinish, async () => {
    const checks = await listChecks(deps, repo, pr);
    if (pending(checks).length) return undefined;
    await deps.sleep(LIMITS.checksSettle);
    const again = await listChecks(deps, repo, pr);
    return sameSet(key(again), key(checks)) ? again : undefined;
  });
  return finished ?? "timeout";
}

async function allowedBy(
  deps: Deps,
  command: string,
  cwd: string,
): Promise<void> {
  const refusal = await deps.policy(command, cwd);
  if (refusal) {
    throw new Stop("refused", `bash-policy refuses \`${command}\`: ${refusal}`);
  }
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
  if (!(await listChecks(deps, repo, pr)).length) {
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
  for (
    const args of [
      ["rebase", "--quiet", base],
      ["reset", "--quiet", "--hard", old],
      pushArgs,
    ]
  ) {
    await allowedBy(deps, `git ${args.join(" ")}`, wt);
  }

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

  const checks = await settledChecks(deps, repo, pr, head);
  if (checks === "none") throw iterate("no checks ran on the rebased head");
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
  await allowedBy(deps, `gh ${args.join(" ")}`, opts.cwd);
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

async function runsOn(deps: Deps, repo: string, sha: string) {
  const list = () =>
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
  const appeared = await until(deps, LIMITS.runsAppear, async () => {
    const runs = await list();
    return runs.length ? runs : undefined;
  });
  if (!appeared) return { runs: [] as WorkflowRun[], finished: true };
  // A deploy that a workflow_run trigger starts appears only once the run before it ends.
  const key = (rs: WorkflowRun[]) =>
    rs.map((r) => `${r.url} ${r.status} ${r.conclusion}`);
  const done = await until(deps, LIMITS.runsFinish, async () => {
    const runs = await list();
    if (!runs.every((r) => r.status === "completed")) return undefined;
    await deps.sleep(LIMITS.runsSettle);
    const again = await list();
    return sameSet(key(again), key(runs)) ? again : undefined;
  });
  return done
    ? { runs: done, finished: true }
    : { runs: await list(), finished: false };
}

const OK = new Set(["success", "skipped", "neutral"]);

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
      // Asked before a rebase too, so a merge the repository forbids pushes nothing first.
      await allowedBy(
        deps,
        `gh ${mergeArgs(opts, repo, pr, head).join(" ")}`,
        opts.cwd,
      );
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
      } else {
        const checks = await listChecks(deps, repo, pr);
        if (pending(checks).length) {
          const settled = await settledChecks(deps, repo, pr, head);
          samePr(await viewPr(deps, repo, pr), { head, base }, "while waiting");
          if (settled === "none") {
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

    const { runs, finished } = await runsOn(deps, repo, sha);
    const summary = runs.length
      ? runs.map((r) =>
        `${r.workflowName} ${
          r.status === "completed" ? r.conclusion : r.status
        }`
      ).join(", ")
      : "none";
    const bad = runs.filter((r) =>
      r.status === "completed" && !OK.has(r.conclusion)
    );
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

const EXIT = { done: 0, merged: 1, refused: 2, iterate: 3, error: 4 } as const;
const BUN_FLAGS = ["--no-env-file", "--no-install", "--config=/dev/null"];
const BASH_POLICY = join(
  import.meta.dirname,
  "../../../scripts/bash-policy.ts",
);

// The push and the merge run as children of this script, where no PreToolUse hook sees
// them, so each goes through bash-policy as the Bash call it stands for.
export async function bashPolicy(command: string, cwd: string) {
  const r = await run(process.execPath, [...BUN_FLAGS, BASH_POLICY], {
    cwd,
    stdin: JSON.stringify({
      hook_event_name: "PreToolUse",
      session_id: "autopilot-merge-pr",
      tool_name: "Bash",
      tool_input: { command },
      cwd,
    }),
  });
  if (r.code === 0) return null;
  if (r.code === 2) {
    return r.stderr.trim().split("\n").map((l) => l.trim()).filter(Boolean)
      .join(" ") || "refused";
  }
  throw new Error(`bash-policy exited ${r.code}: ${firstLine(r.stderr)}`);
}

const USAGE =
  "usage: merge-pr.ts --ledger <path> --unit <#> --method squash|merge|rebase [--own-branch --worktree <path>] [--stack] [--delete-branch] [--surface] [--base <branch>] [--repo <owner/name>]";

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
  const method = values.method;
  if (
    !values.ledger || !values.unit ||
    (method !== "squash" && method !== "merge" && method !== "rebase")
  ) {
    console.error(USAGE);
    process.exit(EXIT.refused);
  }
  const deps: Deps = {
    gh: (args, o) => run("gh", args, { cwd: o?.cwd }),
    policy: bashPolicy,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
  };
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
