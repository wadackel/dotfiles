import { assert, assertEquals, assertMatch } from "@std/assert";
import { test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../../../agents/lib/proc.ts";
import { addToSection, buildAdvisorBrief, gapsOf, parseCliArgs, parseReport, recordReport } from "./ledger.ts";
import { findUnitsRow, readConditions, updateRow } from "./merge-pr.ts";

const SCRIPT = join(import.meta.dirname, "ledger.ts");
const HEAD = "a".repeat(40);

const LEDGER = `# Autopilot: test

Status: running

## Units

| # | Unit | Agent | Branch | Start sha | Do file | Review | Check | PR | ALL_PASS head | Verified by | State |
|---|------|-------|--------|-----------|---------|--------|-------|----|---------------|-------------|-------|
| 1 | first | a1 | | 1111111 | /p/u1.do.md | | | | | | in progress |
| 2 | second | a2 | | 1111111 | /p/u2.do.md | | | | | | todo |

## Run rules

- none

## Parked

## Review hunks

## Decisions

## Notes
`;

const report = (over: Record<string, string> = {}) => {
  const fields: Record<string, string> = {
    STATUS: "DONE",
    "Do file": "/p/u1.do.md",
    Branch: "fix/one",
    Worktree: "/r/.claude/worktrees/agent-1",
    PR: "https://github.com/o/r/pull/12",
    "ALL_PASS head": HEAD,
    Review: "PASS",
    "Review head": HEAD,
    "Review hunks": "none",
    Decisions:
      "\n- kept X over Y → to reverse: use Y\n- chose A over B → to reverse: B",
    Parked: "none",
    Blocked: "none",
    Unverified: "none",
    ...over,
  };
  return Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join("\n");
};

test("parseReport reads one-line and multi-line labels, Review apart from Review head", () => {
  const r = parseReport(report());
  assertEquals(r.Review, ["PASS"]);
  assertEquals(r["Review head"], [HEAD]);
  assertEquals(r.Decisions, [
    "kept X over Y → to reverse: use Y",
    "chose A over B → to reverse: B",
  ]);
});

test("gapsOf accepts a complete DONE report and a PARKED one without a PR", () => {
  assertEquals(gapsOf(parseReport(report())), []);
  assertEquals(
    gapsOf(
      parseReport(
        report({ STATUS: "PARKED", PR: "none", Review: "not run: parked" }),
      ),
    ),
    [],
  );
});

test("gapsOf lists what a DONE report lacks", () => {
  const gaps = gapsOf(
    parseReport(
      report({ PR: "none", "ALL_PASS head": "abc1234", Review: "OPEN: x" }),
    ),
  );
  assert(gaps.includes("DONE without a PR"));
  assert(gaps.some((g) => g.includes("ALL_PASS head")));
  assert(gaps.includes("DONE without `Review: PASS`"));
  const missing = gapsOf(
    parseReport(
      report().split("\n").filter((l) => !l.startsWith("Worktree")).join("\n"),
    ),
  );
  assertEquals(missing, ["no `Worktree:` line"]);
});

test("gapsOf refuses a Review head that is not the ALL_PASS head, and accepts none (why)", () => {
  assert(
    gapsOf(parseReport(report({ "Review head": "b".repeat(40) }))).some((g) =>
      g.includes("is not the ALL_PASS head")
    ),
  );
  assertEquals(
    gapsOf(
      parseReport(
        report({ "ALL_PASS head": "none (no checks above the bottom)" }),
      ),
    ),
    [],
  );
});

test("recordReport writes the row and the sections, and a second run adds nothing", () => {
  const r = parseReport(report({
    "Review hunks":
      "\n- 取り消せない操作 deploy.yml:3 publishes on merge\n- 外部への書き込み・送信 api.ts:9 posts",
    Parked: "Should X? Recommendation: yes",
  }));
  const { text, summary } = recordReport(LEDGER, "1", r);
  assertMatch(
    text,
    /\| 1 \| first \| a1 \| fix\/one \| 1111111 \| \/p\/u1\.do\.md \| PASS at a{40} \|  \| https:\/\/github\.com\/o\/r\/pull\/12 \| a{40} \|  \| in progress \|/,
  );
  assertMatch(
    text,
    /## Review hunks\n\n- 1 #12: 取り消せない操作 deploy\.yml:3 publishes on merge\n- 1 #12: 外部への書き込み・送信 api\.ts:9 posts\n\n## Decisions/,
  );
  assertMatch(
    text,
    /## Decisions\n\n- 1: kept X over Y → to reverse: use Y\n- 1: chose A over B → to reverse: B\n\n## Notes/,
  );
  assertMatch(
    text,
    /## Parked\n\n1\. Should X\? Recommendation: yes \(unit 1\)\n\n## Review hunks/,
  );
  assert(
    summary.some((s) => s.startsWith("Holds the merge: 取り消せない操作")),
  );
  assertEquals(recordReport(text, "1", r).text, text);
});

test("recordReport leaves other rows alone and keeps OPEN as the unit wrote it", () => {
  const { text } = recordReport(
    LEDGER,
    "2",
    parseReport(
      report({
        STATUS: "PARKED",
        PR: "none",
        Review: "OPEN: a race in x.ts:4",
      }),
    ),
  );
  assertMatch(text, /\| 1 \| first \| a1 \| \| 1111111/);
  assertMatch(
    text,
    /\| 2 \| second \| a2 \| fix\/one \| 1111111 \| \/p\/u2\.do\.md \| OPEN: a race in x\.ts:4 \|/,
  );
});

test("addToSection replaces a lone none, and creates a missing section at the end", () => {
  assertMatch(
    addToSection(LEDGER, "Run rules", ["- 1: use pnpm"]),
    /## Run rules\n\n- 1: use pnpm\n\n## Parked/,
  );
  assertMatch(
    addToSection(LEDGER, "Advisor log", ["- 1: check → CLEAR"]),
    /## Notes\n\n## Advisor log\n\n- 1: check → CLEAR\n$/,
  );
});

test("the CLI records a report, refuses one with gaps, and sets cells", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ledger-test-"));
  try {
    const ledger = join(dir, "run.autopilot.md");
    await writeFile(ledger, LEDGER);
    const bad = join(dir, "bad.md");
    await writeFile(bad, report({ PR: "none" }));
    const flags = ["--no-env-file", "--no-install", "--config=/dev/null"];
    const refused = await run("bun", [
      ...flags,
      SCRIPT,
      "report",
      "--ledger",
      ledger,
      "--unit",
      "1",
      "--file",
      bad,
    ]);
    assertEquals(refused.code, 1);
    assertMatch(
      refused.stdout,
      /GAPS \(nothing written\):\n- DONE without a PR/,
    );
    assertEquals(await readFile(ledger, "utf8"), LEDGER);
    const good = join(dir, "good.md");
    await writeFile(good, report());
    const ok = await run("bun", [
      ...flags,
      SCRIPT,
      "report",
      "--ledger",
      ledger,
      "--unit",
      "1",
      "--file",
      good,
    ]);
    assertEquals(ok.code, 0, ok.stderr);
    assertMatch(
      ok.stdout.trimEnd(),
      /^unit 1: DONE, PR https:\/\/github\.com\/o\/r\/pull\/12, Review PASS at a{40}\nWorktree: \/r\/\.claude\/worktrees\/agent-1\nCheck so far: none$/,
    );
    const set = await run("bun", [
      ...flags,
      SCRIPT,
      "set",
      "--ledger",
      ledger,
      "--unit",
      "1",
      "Check=CLEAR (check 1)",
      "State=done",
    ]);
    assertEquals(set.code, 0, set.stderr);
    assertMatch(
      await readFile(ledger, "utf8"),
      /\| PASS at a{40} \| CLEAR \(check 1\) \| .* \| done \|/,
    );
    const unknown = await run("bun", [
      ...flags,
      SCRIPT,
      "set",
      "--ledger",
      ledger,
      "--unit",
      "1",
      "Nope=x",
    ]);
    assertEquals(unknown.code, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("merge-pr.ts reads its merge conditions from a row this script wrote", () => {
  const { text } = recordReport(LEDGER, "1", parseReport(report()));
  const checked = updateRow(findUnitsRow(text, "1"), {
    set: { Check: "CLEAR (check 1)" },
  });
  const c = readConditions(findUnitsRow(checked, "1"));
  assertEquals([c.pr, c.prRepo, c.reviewHead, c.allPassHead, c.branch], [
    12,
    "o/r",
    HEAD,
    HEAD,
    "fix/one",
  ]);
});

test("recordReport warns when the Agent column is empty and stays silent when populated", () => {
  const populated = recordReport(LEDGER, "1", parseReport(report()));
  assert(!populated.summary.some((l) => l.startsWith("Warning: Agent")));

  const missingLedger = LEDGER.replace("| 1 | first | a1 |", "| 1 | first |  |");
  const missing = recordReport(missingLedger, "1", parseReport(report()));
  assert(
    missing.summary.some((l) =>
      l.includes("Warning: Agent column is empty") && l.includes("--unit 1 Agent=<id>")
    ),
  );
});

test("parseCliArgs and `ledger.ts add` accept leading `- ` bullet lines without `--`", async () => {
  const parsed = parseCliArgs([
    "--ledger",
    "/tmp/x.md",
    "--section",
    "Run rules",
    "- advisor: keep scope narrow",
    "- unit 2: wait for #40",
  ]);
  assertEquals(parsed.values.ledger, "/tmp/x.md");
  assertEquals(parsed.values.section, "Run rules");
  assertEquals(parsed.positionals, [
    "- advisor: keep scope narrow",
    "- unit 2: wait for #40",
  ]);

  const dir = await mkdtemp(join(tmpdir(), "ledger-add-bullet-"));
  const flags = ["--no-env-file", "--no-install", "--config=/dev/null"];
  try {
    const ledger = join(dir, "run.autopilot.md");
    await writeFile(ledger, LEDGER);
    const res = await run("bun", [
      ...flags,
      SCRIPT,
      "add",
      "--ledger",
      ledger,
      "--section",
      "Run rules",
      "- advisor: line one",
      "- controller: line two",
    ]);
    assertEquals(res.code, 0, res.stderr);
    const updated = await readFile(ledger, "utf8");
    assertMatch(
      updated,
      /## Run rules\n\n- advisor: line one\n- controller: line two\n\n## Parked/,
    );
    const badVerb = await run("bun", [
      ...flags,
      SCRIPT,
      "pre-clear",
      "--ledger",
      ledger,
    ]);
    assertEquals(badVerb.code, 2);
    assertMatch(badVerb.stderr, /unknown verb `pre-clear`/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("advisor-brief bundles only contract, run rules, target unit row, do file, and report", async () => {
  const dir = await mkdtemp(join(tmpdir(), "adv-brief-"));
  try {
    const doFile = join(dir, "u1.do.md");
    const repFile = join(dir, "report.md");
    const ledger = join(dir, "run.autopilot.md");
    const outFile = join(dir, "brief.md");
    await writeFile(doFile, "# Do u1\n- Done: passes\n");
    await writeFile(repFile, report({ "Do file": doFile }));
    const fullLedger = `# Autopilot: shrink brief

Status: running
Goal: fix two bugs

## Contract

### Done criteria
- bug 1 fixed — evidence: pending

## Units

| # | Unit | Agent | Branch | Start sha | Do file | Review | Check | PR | ALL_PASS head | Verified by | State |
|---|------|-------|--------|-----------|---------|--------|-------|----|---------------|-------------|-------|
| 1 | first | a1 | fix/one | 1111111 | ${doFile} | PASS at ${HEAD} | | #12 | none (CI deferred) | | in progress |
| 2 | second-secret-other-unit | a2 | fix/two | 1111111 | /p/u2.do.md | | | | | | done |

## Run rules

- u1: always quote paths

## Advisor log

- u2: huge historical entry that must stay out of u1 brief
`;
    await writeFile(ledger, fullLedger);
    const briefUnit = buildAdvisorBrief(fullLedger, "1");
    assertMatch(briefUnit, /bug 1 fixed/);
    assertMatch(briefUnit, /always quote paths/);
    assertMatch(briefUnit, /\| 1 \| first \|/);
    assertEquals(briefUnit.includes("second-secret-other-unit"), false);
    assertEquals(briefUnit.includes("huge historical entry"), false);

    const flags = ["--no-env-file", "--no-install", "--config=/dev/null"];
    const res = await run("bun", [
      ...flags,
      SCRIPT,
      "advisor-brief",
      "--ledger",
      ledger,
      "--unit",
      "1",
      "--report",
      repFile,
      "--out",
      outFile,
    ]);
    assertEquals(res.code, 0, res.stderr);
    const written = await readFile(outFile, "utf8");
    assertMatch(written, /# Do u1/);
    assertMatch(written, /STATUS: DONE/);
    assertEquals(written.includes("second-secret-other-unit"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
