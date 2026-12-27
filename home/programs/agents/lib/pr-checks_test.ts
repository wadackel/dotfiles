import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertEquals, assertRejects } from "@std/assert";
import { test } from "bun:test";
import {
  appearPoll,
  type Check,
  deferredPoll,
  effectiveSettle,
  finishPoll,
  type Gate,
  inspectLocalWorkflows,
  isRateLimitError,
  jittered,
  listChecks,
  parseGithubRepo,
  parseStatusCheckRollup,
  settleChecks,
  type Settled,
  SHORT_SETTLE,
  until,
} from "./pr-checks.ts";
import { run, type RunResult } from "./proc.ts";

const MIN = 60_000;
const LIMITS = { appear: 2 * MIN, finish: 10 * MIN, settle: 30_000 };

function clockAndGh(checks: (t: number) => Check[] | string) {
  let t = 0;
  const deps = {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
    gh: async (): Promise<RunResult> => {
      const c = checks(t);
      return typeof c === "string"
        ? { code: 1, signal: null, stdout: "", stderr: c }
        : { code: 0, signal: null, stdout: JSON.stringify(c), stderr: "" };
    },
  };
  return { deps, time: () => t };
}

const settle = (
  checks: (t: number) => Check[] | string,
  gate: (phase: "appear" | "finish", t: number) => Gate = () => "go",
  idle?: (c: Check) => boolean,
) => {
  const { deps, time } = clockAndGh(checks);
  return settleChecks(deps, {
    repo: "o/r",
    pr: 1,
    limits: LIMITS,
    gate: async (phase) => gate(phase, time()),
    idle,
  }).then((r): [Settled, number] => [r, time()]);
};

const pass = [{ name: "t", bucket: "pass" }];

test("listChecks reads no checks from stderr and fails on anything else", async () => {
  const { deps } = clockAndGh(() => "no checks reported on the 'x' branch");
  assertEquals(await listChecks(deps.gh, "o/r", 1), []);
  const broken = clockAndGh(() => "HTTP 401: Bad credentials");
  await assertRejects(
    () => listChecks(broken.deps.gh, "o/r", 1),
    Error,
    "gh pr checks: HTTP 401",
  );
});

test("a look the gate holds back does not count as the checks being absent", async () => {
  const [r] = await settle(
    () => pass,
    (phase, t) => (phase === "appear" && t < MIN ? "wait" : "go"),
  );
  assertEquals(r, { kind: "settled", checks: pass });
});

test("the gate ends the wait with its reason", async () => {
  const [r, t] = await settle(
    () => [{ name: "t", bucket: "pending" }],
    (_, t) => (t >= 3 * MIN ? { stop: "moved" } : "go"),
  );
  assertEquals(r, { kind: "stopped", reason: "moved" });
  assertEquals(t < 4 * MIN, true);
});

test("nothing registered by the appear limit is none", async () => {
  const [r, t] = await settle(() => "no checks reported");
  assertEquals(r, { kind: "none" });
  assertEquals(t <= LIMITS.appear + 20_000, true);
});

test("an idle check does not hold the wait", async () => {
  const held = [{ name: "t", bucket: "pass" }, {
    name: "deploy",
    bucket: "pending",
    state: "WAITING",
  }];
  const [r] = await settle(() => held, undefined, (c) => c.state === "WAITING");
  assertEquals(r, { kind: "settled", checks: held });
});

test("a check that appears during the settle restarts it", async () => {
  const late = [...pass, { name: "follow-up", bucket: "pending" }];
  const [r, t] = await settle((t) =>
    t < 20_000
      ? pass
      : t < 3 * MIN
      ? late
      : [...pass, { name: "follow-up", bucket: "pass" }]
  );
  assertEquals(r.kind, "settled");
  assertEquals(t >= 3 * MIN, true);
});

test("the verdict comes from gh pr checks, not from a rollup holding a replaced run", async () => {
  const replaced = [...pass, { name: "t", bucket: "cancel" }];
  const [r] = await settle(() => pass, () => ({ checks: replaced }));
  assertEquals(r, { kind: "settled", checks: pass });
});

test("a failure only gh pr checks shows is not passed over", async () => {
  const bad = [{ name: "t", bucket: "fail" }];
  const [r] = await settle(() => bad, () => ({ checks: pass }));
  assertEquals(r, { kind: "settled", checks: bad });
});

test("a finished rollup waits while gh pr checks still shows a pending check", async () => {
  const [r, t] = await settle(
    (t) => [{ name: "t", bucket: t < 3 * MIN ? "pending" : "pass" }],
    () => ({ checks: pass }),
  );
  assertEquals(r, { kind: "settled", checks: pass });
  assertEquals(t >= 3 * MIN, true);
});

test("a timeout lists what gh pr checks shows, and the last look when that fails", async () => {
  const running = { name: "e2e", bucket: "pending" };
  const looked = [...pass, { name: "t", bucket: "cancel" }, running];
  const [r] = await settle(() => [...pass, running], () => ({ checks: looked }));
  assertEquals(r, { kind: "timeout", checks: [...pass, running] });
  const [replaced] = await settle(() => pass, () => ({ checks: looked }));
  assertEquals(replaced, { kind: "timeout", checks: looked });
  const [down] = await settle(() => "HTTP 502", () => ({ checks: looked }));
  assertEquals(down, { kind: "timeout", checks: looked });
});

test("only the runs on the default branch wait longer for a chained workflow", () => {
  const wf = { matchedRepo: true, hasChained: false, hasPush: true };
  const long = { settle: MIN, minAgeBeforeSettle: 0 };
  assertEquals(effectiveSettle(wf, MIN), SHORT_SETTLE);
  assertEquals(effectiveSettle({ ...wf, hasChained: true }, MIN), long);
  assertEquals(effectiveSettle(undefined, MIN), long);
});

test("until rethrows a probe still failing at the limit", async () => {
  const { deps } = clockAndGh(() => []);
  await assertRejects(
    () =>
      until(deps, MIN, async () => {
        throw new Error("down");
      }),
    Error,
    "down",
  );
});

test("progressive polls and minAgeBeforeSettle guard fast labeler races", async () => {
  const sleeps: number[] = [];
  let t = 0;
  const deps = {
    now: () => t,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
    gh: async (): Promise<RunResult> => {
      // Nothing at t=0, fast 2s labeler passes at t=5s, real CI registers at t=10s and finishes at t=25s.
      const checks: Check[] = t < 5_000
        ? []
        : t < 10_000
        ? [{ name: "labeler", bucket: "pass" }]
        : t < 25_000
        ? [
          { name: "labeler", bucket: "pass" },
          { name: "ci", bucket: "pending" },
        ]
        : [
          { name: "labeler", bucket: "pass" },
          { name: "ci", bucket: "pass" },
        ];
      return { code: 0, signal: null, stdout: JSON.stringify(checks), stderr: "" };
    },
  };
  const res = await settleChecks(deps, {
    repo: "o/r",
    pr: 1,
    limits: {
      appear: 2 * MIN,
      finish: 10 * MIN,
      ...SHORT_SETTLE,
      appearPoll,
      poll: finishPoll,
    },
    gate: async () => "go",
  });
  assertEquals(res.kind, "settled");
  assertEquals(res.kind === "settled" ? res.checks.length : 0, 2);
  // First appear poll was 5s, first settle respected the 15s floor (catching `ci`), final settle was 5s.
  assertEquals(sleeps[0], 5_000);
  assertEquals(sleeps[1], 15_000);
  assertEquals(sleeps.at(-1), 5_000);
});

test("inspectLocalWorkflows handles .yml/.yaml and fails safe on repo mismatch", async () => {
  assertEquals(parseGithubRepo("git@github.com:org/repo.git"), "org/repo");
  assertEquals(parseGithubRepo("https://github.com/org/repo"), "org/repo");
  const dir = await mkdtemp(join(tmpdir(), "pr-checks-wf-"));
  try {
    await run("git", ["-C", dir, "init", "-q"]);
    await run("git", [
      "-C",
      dir,
      "remote",
      "add",
      "origin",
      "https://github.com/o/r.git",
    ]);
    await mkdir(join(dir, ".github/workflows"), { recursive: true });
    await writeFile(
      join(dir, ".github/workflows/ci.yaml"),
      "on:\n  pull_request:\njobs: {}\n",
    );
    assertEquals(await inspectLocalWorkflows(dir, "o/r"), {
      matchedRepo: true,
      hasChained: false,
      hasPush: false,
    });
    // Repo mismatch falls back conservatively.
    assertEquals(await inspectLocalWorkflows(dir, "other/repo"), {
      matchedRepo: false,
      hasChained: true,
      hasPush: true,
    });
    await writeFile(
      join(dir, ".github/workflows/deploy.yml"),
      "on:\n  push:\n  workflow_run:\njobs: {}\n",
    );
    assertEquals(await inspectLocalWorkflows(dir, "o/r"), {
      matchedRepo: true,
      hasChained: true,
      hasPush: true,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parseStatusCheckRollup maps CheckRun and StatusContext entries to Check buckets", () => {
  const parsed = parseStatusCheckRollup([
    { __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" },
    { __typename: "CheckRun", name: "lint", status: "IN_PROGRESS", conclusion: null },
    { __typename: "CheckRun", name: "docs", status: "COMPLETED", conclusion: "SKIPPED" },
    { __typename: "CheckRun", name: "bench", status: "COMPLETED", conclusion: "FAILURE" },
    { __typename: "CheckRun", name: "old", status: "COMPLETED", conclusion: "CANCELLED" },
    { __typename: "StatusContext", context: "gate/all", state: "SUCCESS" },
    { __typename: "StatusContext", context: "gate/wait", state: "PENDING" },
    { __typename: "StatusContext", context: "gate/err", state: "ERROR" },
  ]);
  assertEquals(
    parsed.map((c) => [c.name, c.bucket]),
    [
      ["ci", "pass"],
      ["lint", "pending"],
      ["docs", "skipping"],
      ["bench", "fail"],
      ["old", "cancel"],
      ["gate/all", "pass"],
      ["gate/wait", "pending"],
      ["gate/err", "fail"],
    ],
  );
});

test("settleChecks reads gh pr checks once, for the verdict, when the gate returns the rollup", async () => {
  let ghCalls = 0;
  let t = 0;
  const deps = {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
    gh: async (): Promise<RunResult> => {
      ghCalls++;
      return {
        code: 0,
        signal: null,
        stdout: JSON.stringify(pass),
        stderr: "",
      };
    },
  };
  const settled = await settleChecks(deps, {
    repo: "o/r",
    pr: 1,
    limits: LIMITS,
    gate: async () => ({
      checks: t < 5 * MIN ? [{ name: "t", bucket: "pending" }] : pass,
    }),
  });
  assertEquals(settled, { kind: "settled", checks: pass });
  assertEquals(ghCalls, 1);
});

test("until backs off exponentially on rate-limit errors and jittered stays bounded", async () => {
  assertEquals(isRateLimitError(new Error("HTTP 403: API rate limit exceeded")), true);
  assertEquals(isRateLimitError(new Error("HTTP 429 Too Many Requests")), true);
  assertEquals(isRateLimitError(new Error("network reset")), false);
  const sleeps: number[] = [];
  let t = 0;
  let attempts = 0;
  const res = await until(
    {
      now: () => t,
      sleep: async (ms) => {
        sleeps.push(ms);
        t += ms;
      },
    },
    10 * MIN,
    async () => {
      attempts++;
      if (attempts <= 2) throw new Error("HTTP 429 rate limit");
      return "ok";
    },
    10_000,
  );
  assertEquals(res, "ok");
  assertEquals(sleeps, [20_000, 40_000]);
  const j = jittered(deferredPoll, () => 0);
  assertEquals((j as (ms: number) => number)(0), 12_000);
  assertEquals((j as (ms: number) => number)(4 * MIN), 24_000);
});
