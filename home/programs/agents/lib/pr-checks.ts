/**
 * Waits for a pull request's checks, for the scripts that act on a PR once CI is done
 * (iterate-pr's watch-pr.ts, autopilot's merge-pr.ts). The wait lives here alone, so a
 * switch from polling to `gh event listen` is a change to this file.
 */
import type { RunResult } from "./proc.ts";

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
  poll = POLL,
): Promise<T | undefined> {
  const end = clock.now() + limit;
  for (;;) {
    let got: T | undefined;
    let failed: unknown = null;
    try {
      got = await probe();
    } catch (e) {
      failed = e;
    }
    if (got !== undefined) return got;
    if (clock.now() >= end) {
      if (failed) throw failed;
      return undefined;
    }
    await clock.sleep(poll);
  }
}

export type SettleLimits = {
  /** How long to wait for the first check to be registered. */
  appear: number;
  /** How long to wait, after that, for every check to finish. */
  finish: number;
  /** How long finished checks must stay the same before they count as settled. */
  settle: number;
  poll?: number;
};

export type Settled =
  | { kind: "settled"; checks: Check[] }
  | { kind: "none" }
  | { kind: "timeout"; checks: Check[] }
  | { kind: "stopped"; reason: string };

/**
 * What to do before a look at the checks: `go` looks, `wait` skips this look (the PR does
 * not show the expected head yet), and `stop` ends the wait with its reason.
 */
export type Gate = "go" | "wait" | { stop: string };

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
// since a workflow that another one starts appears only after the first.
export async function settleChecks(
  deps: Clock & { gh: Gh },
  input: SettleInput,
): Promise<Settled> {
  const { repo, pr, limits, fields, gate } = input;
  const idle = input.idle ?? (() => false);
  const poll = limits.poll ?? POLL;
  const look = async (
    phase: "appear" | "finish",
  ): Promise<Check[] | Stopped | undefined> => {
    const g = await gate(phase);
    if (g === "wait") return undefined;
    if (g !== "go") return new Stopped(g.stop);
    return listChecks(deps.gh, repo, pr, fields);
  };
  const waiting = (checks: Check[]) =>
    pending(checks).filter((c) => !idle(c)).length > 0;
  const key = (cs: Check[]) => cs.map((c) => `${c.name}=${c.bucket}`).sort();

  const appeared = await until(deps, limits.appear, async () => {
    const got = await look("appear");
    if (got instanceof Stopped) return got;
    return got?.length ? got : undefined;
  }, poll);
  if (!appeared) return { kind: "none" };
  if (appeared instanceof Stopped) {
    return { kind: "stopped", reason: appeared.reason };
  }

  let last: Check[] = appeared;
  const finished = await until(deps, limits.finish, async () => {
    const got = await look("finish");
    if (got instanceof Stopped || got === undefined) return got;
    last = got;
    if (waiting(got)) return undefined;
    await deps.sleep(limits.settle);
    const again = await look("finish");
    if (again instanceof Stopped || again === undefined) return again;
    last = again;
    return key(again).join("\n") === key(got).join("\n") ? again : undefined;
  }, poll);
  if (!finished) return { kind: "timeout", checks: last };
  if (finished instanceof Stopped) {
    return { kind: "stopped", reason: finished.reason };
  }
  return { kind: "settled", checks: finished };
}
