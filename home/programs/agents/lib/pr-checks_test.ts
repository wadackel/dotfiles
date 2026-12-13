import { assertEquals, assertRejects } from "@std/assert";
import { test } from "bun:test";
import {
  type Check,
  type Gate,
  listChecks,
  settleChecks,
  type Settled,
  until,
} from "./pr-checks.ts";
import type { RunResult } from "./proc.ts";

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
