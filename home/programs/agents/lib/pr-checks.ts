/**
 * Waits for a pull request's checks, for the scripts that act on a PR once CI is done
 * (iterate-pr's watch-pr.ts, autopilot's merge-pr.ts). The wait lives here alone, so a
 * switch from polling to `gh event listen` is a change to this file.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { run, type RunResult } from "./proc.ts";

export type Gh = (
  args: string[],
  opts?: { cwd?: string },
) => Promise<RunResult>;

export type Clock = {
  sleep: (ms: number) => Promise<void>;
  now: () => number;
};

export type Check = {
  name: string;
  bucket: string;
  state?: string;
  link?: string;
  workflow?: string;
  description?: string;
};

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const POLL = 20 * SECOND;

export type PollInterval = number | ((elapsedMs: number) => number);

// Progressive polling trims check-registration and short-CI lag without raising steady-state API load.
export const appearPoll: PollInterval = (elapsedMs) =>
  elapsedMs < 30 * SECOND ? 5 * SECOND : POLL;
export const finishPoll: PollInterval = (elapsedMs) =>
  elapsedMs < 3 * MINUTE ? 10 * SECOND : POLL;
// Background unlocked pollers run in parallel across PRs, so steady-state polling backs off
// to 30s to stay safely under GitHub's 5,000 GraphQL points/hour ceiling.
export const deferredPoll: PollInterval = (elapsedMs) =>
  elapsedMs < 3 * MINUTE ? 15 * SECOND : 30 * SECOND;

export function jittered(
  poll: PollInterval,
  random: () => number = Math.random,
): PollInterval {
  return (elapsedMs) => {
    const base = typeof poll === "function" ? poll(elapsedMs) : poll;
    return Math.max(100, Math.round(base * (0.8 + random() * 0.4)));
  };
}

export function isRateLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /rate limit|secondary rate|abuse detection|\b403\b|\b429\b/i.test(msg);
}

type RollupItem = {
  __typename?: string;
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string | null;
  state?: string | null;
  detailsUrl?: string;
  targetUrl?: string;
  workflowName?: string;
};

// Maps `gh pr view --json statusCheckRollup` entries into the same Check shape as `gh pr checks`,
// letting callers fetch headRefOid, mergeStateStatus, reviewDecision, and checks in one GraphQL call.
// The rollup keeps runs that a newer run of the same check replaced, a cancelled one included, so
// it says whether anything still runs, not whether the PR passed: take the verdict from `listChecks`.
export function parseStatusCheckRollup(rollup: unknown[]): Check[] {
  const checks: Check[] = [];
  for (const raw of rollup) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as RollupItem;
    if (item.__typename === "StatusContext" || (!item.name && item.context)) {
      const name = item.context ?? "";
      if (!name) continue;
      const st = (item.state ?? "").toUpperCase();
      const bucket = st === "SUCCESS"
        ? "pass"
        : st === "PENDING" || st === "EXPECTED"
        ? "pending"
        : "fail";
      checks.push({
        name,
        bucket,
        state: st || undefined,
        link: item.targetUrl,
      });
      continue;
    }
    const name = item.name ?? "";
    if (!name) continue;
    const status = (item.status ?? "").toUpperCase();
    const conclusion = (item.conclusion ?? "").toUpperCase();
    let bucket: string;
    if (status && status !== "COMPLETED") {
      bucket = "pending";
    } else if (conclusion === "SUCCESS") {
      bucket = "pass";
    } else if (conclusion === "SKIPPED" || conclusion === "NEUTRAL") {
      bucket = "skipping";
    } else if (conclusion === "CANCELLED") {
      bucket = "cancel";
    } else {
      bucket = "fail";
    }
    checks.push({
      name,
      bucket,
      state: status && status !== "COMPLETED" ? status : conclusion || undefined,
      link: item.detailsUrl,
      workflow: item.workflowName,
    });
  }
  return checks;
}

export type LocalWorkflows = {
  matchedRepo: boolean;
  hasChained: boolean;
  hasPush: boolean;
};

export function parseGithubRepo(remoteUrl: string): string | null {
  const m = remoteUrl
    .trim()
    .match(/github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i);
  return m ? m[1]! : null;
}

// Inspects local workflow triggers only when `cwd`'s origin remote matches `expectedRepo`,
// failing safe to the conservative defaults when invoked from another directory or repo.
export async function inspectLocalWorkflows(
  cwd: string,
  expectedRepo: string,
): Promise<LocalWorkflows> {
  const fallback: LocalWorkflows = {
    matchedRepo: false,
    hasChained: true,
    hasPush: true,
  };
  const [remote, top] = await Promise.all([
    run("git", ["-C", cwd, "remote", "get-url", "origin"]),
    run("git", ["-C", cwd, "rev-parse", "--show-toplevel"]),
  ]);
  if (remote.code !== 0 || top.code !== 0) return fallback;
  const originRepo = parseGithubRepo(remote.stdout);
  if (!originRepo || originRepo.toLowerCase() !== expectedRepo.toLowerCase()) {
    return fallback;
  }
  const wfDir = join(top.stdout.trim(), ".github/workflows");
  if (!existsSync(wfDir)) {
    return { matchedRepo: true, hasChained: false, hasPush: false };
  }
  let hasChained = false;
  let hasPush = false;
  try {
    for (const name of readdirSync(wfDir)) {
      if (!/\.ya?ml$/i.test(name)) continue;
      const text = readFileSync(join(wfDir, name), "utf8");
      if (
        /^\s*(?:workflow_run|repository_dispatch)\s*:/m.test(text) ||
        /\bon\s*:\s*(?:workflow_run|repository_dispatch)\b/m.test(text) ||
        /\bon\s*:\s*\[[^\]]*\b(?:workflow_run|repository_dispatch)\b/m.test(
          text,
        )
      ) {
        hasChained = true;
      }
      if (
        /^\s*push\s*:/m.test(text) ||
        /\bon\s*:\s*(?:push\b|\[[^\]]*\bpush\b)/m.test(text)
      ) {
        hasPush = true;
      }
    }
  } catch {
    return fallback;
  }
  return { matchedRepo: true, hasChained, hasPush };
}

// A 5s settle with a 15s floor from first check appearance avoids false early passes when a 2s
// labeler finishes before sibling CI workflows register. A longer wait for repositories with chained
// workflows found nothing more: a `workflow_run` run belongs to the default branch, not to the PR.
// One that posts a status on the PR's head later than this is missed.
export const SHORT_SETTLE = {
  settle: 5 * SECOND,
  minAgeBeforeSettle: 15 * SECOND,
};

// For the runs on the default branch, where a chained workflow does add a run later.
export function effectiveSettle(
  wf: LocalWorkflows | undefined,
  longSettle: number,
): { settle: number; minAgeBeforeSettle: number } {
  if (wf?.matchedRepo && !wf.hasChained) return SHORT_SETTLE;
  return { settle: longSettle, minAgeBeforeSettle: 0 };
}

const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";

// `gh pr checks` exits 8 while checks are pending and 1 when one failed, with the JSON on
// stdout either way; a PR with no checks gets only a message on stderr.
export async function listChecks(
  gh: Gh,
  repo: string,
  pr: number,
  fields = "name,bucket",
): Promise<Check[]> {
  const r = await gh([
    "pr",
    "checks",
    String(pr),
    "-R",
    repo,
    "--json",
    fields,
  ]);
  if (r.stdout.trim()) return JSON.parse(r.stdout) as Check[];
  if (/no checks reported/i.test(r.stderr)) return [];
  throw new Error(`gh pr checks: ${firstLine(r.stderr) || `exit ${r.code}`}`);
}

export const failing = (checks: Check[]) =>
  checks.filter((c) => c.bucket === "fail" || c.bucket === "cancel");
export const pending = (checks: Check[]) =>
  checks.filter((c) => c.bucket === "pending");

// Polls `probe` until it returns a value or `limit` passes. A probe that throws is tried
// again, because one failed gh call in a 45-minute wait should not end the wait; the error
// is thrown only when it is still failing at the limit.
export async function until<T>(
  clock: Clock,
  limit: number,
  probe: () => Promise<T | undefined>,
  poll: PollInterval = POLL,
): Promise<T | undefined> {
  const start = clock.now();
  const end = start + limit;
  let rateLimitStreak = 0;
  for (;;) {
    let got: T | undefined;
    let failed: unknown = null;
    try {
      got = await probe();
      rateLimitStreak = 0;
    } catch (e) {
      failed = e;
      if (isRateLimitError(e)) rateLimitStreak++;
      else rateLimitStreak = 0;
    }
    if (got !== undefined) return got;
    if (clock.now() >= end) {
      if (failed) throw failed;
      return undefined;
    }
    let step = typeof poll === "function" ? poll(clock.now() - start) : poll;
    if (rateLimitStreak > 0) {
      step = Math.min(5 * MINUTE, step * Math.pow(2, rateLimitStreak));
    }
    await clock.sleep(step);
  }
}

export type SettleLimits = {
  /** How long to wait for the first check to be registered. */
  appear: number;
  /** How long to wait, after that, for every check to finish. */
  finish: number;
  /** How long finished checks must stay the same before they count as settled. */
  settle: number;
  /** Minimum elapsed ms from first check appearance before settling (guards fast labeler races). */
  minAgeBeforeSettle?: number;
  appearPoll?: PollInterval;
  poll?: PollInterval;
};

export type Settled =
  | { kind: "settled"; checks: Check[] }
  | { kind: "none" }
  | { kind: "timeout"; checks: Check[] }
  | { kind: "stopped"; reason: string };

/**
 * What to do before a look at the checks: `go` looks via `listChecks`, `{ checks }` supplies
 * the rollup read in the same GraphQL query (one point a look instead of three; the verdict still
 * comes from `listChecks`), `wait` skips this look (the PR does not show the expected head yet),
 * and `stop` ends the wait with its reason.
 */
export type Gate = "go" | "wait" | { stop: string } | { checks: Check[] };

export type SettleInput = {
  repo: string;
  pr: number;
  limits: SettleLimits;
  /** Fields for `gh pr checks --json`; `name` and `bucket` are always needed. */
  fields?: string;
  /**
   * Read before each look at the checks. The caller watches the PR's head here, since checks
   * listed after a push belong to another commit.
   */
  gate: (phase: "appear" | "finish") => Promise<Gate>;
  /** A pending check that will not finish without a person, such as an approval gate. */
  idle?: (check: Check) => boolean;
};

class Stopped {
  readonly reason: string;
  constructor(reason: string) {
    this.reason = reason;
  }
}

// Waits until the PR's checks have all finished and stayed the same for a short while,
// since the checks of one push are not all registered at once.
export async function settleChecks(
  deps: Clock & { gh: Gh },
  input: SettleInput,
): Promise<Settled> {
  const { repo, pr, limits, fields, gate } = input;
  const idle = input.idle ?? (() => false);
  const poll = limits.poll ?? POLL;
  const apPoll = limits.appearPoll ?? poll;
  const look = async (
    phase: "appear" | "finish",
  ): Promise<Check[] | Stopped | undefined> => {
    const g = await gate(phase);
    if (g === "wait") return undefined;
    if (g !== "go") {
      if ("checks" in g) return g.checks;
      return new Stopped(g.stop);
    }
    return listChecks(deps.gh, repo, pr, fields);
  };
  const waiting = (checks: Check[]) =>
    pending(checks).filter((c) => !idle(c)).length > 0;
  const key = (cs: Check[]) =>
    cs.map((c) => `${c.name}=${c.bucket}`).sort().join("\n");

  const appeared = await until(deps, limits.appear, async () => {
    const got = await look("appear");
    if (got instanceof Stopped) return got;
    return got?.length ? got : undefined;
  }, apPoll);
  if (!appeared) return { kind: "none" };
  if (appeared instanceof Stopped) {
    return { kind: "stopped", reason: appeared.reason };
  }
  const appearedAt = deps.now();

  let last: Check[] = appeared;
  const finished = await until(deps, limits.finish, async () => {
    const got = await look("finish");
    if (got instanceof Stopped || got === undefined) return got;
    last = got;
    if (waiting(got)) return undefined;
    const floor = limits.minAgeBeforeSettle ?? 0;
    const settleMs = floor > 0
      ? Math.max(limits.settle, floor - (deps.now() - appearedAt))
      : limits.settle;
    await deps.sleep(settleMs);
    const again = await look("finish");
    if (again instanceof Stopped || again === undefined) return again;
    last = again;
    if (key(again) !== key(got)) return undefined;
    const verdict = await listChecks(deps.gh, repo, pr, fields);
    if (!verdict.length || waiting(verdict)) return undefined;
    return verdict;
  }, poll);
  if (!finished) {
    // `gh pr checks` leaves out a replaced run that is still going; only the last look names it.
    const listed = await listChecks(deps.gh, repo, pr, fields).catch(() => last);
    return { kind: "timeout", checks: waiting(listed) ? listed : last };
  }
  if (finished instanceof Stopped) {
    return { kind: "stopped", reason: finished.reason };
  }
  return { kind: "settled", checks: finished };
}
