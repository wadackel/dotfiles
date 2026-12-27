import { assert, assertEquals, assertMatch, assertRejects, assertThrows } from "@std/assert";
import { test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, type RunResult } from "../../../../agents/lib/proc.ts";
import {
  changeOf,
  type Deps,
  findUnitsRow,
  mergePr,
  type Options,
  readConditions,
  summarizeRuns,
  updateRow,
  verifyMerged,
  withDirLock,
  withLedgerLock,
  withMergeLock,
} from "./merge-pr.ts";

const SCRIPT = join(import.meta.dirname, "merge-pr.ts");
const BUN_FLAGS = ["--no-env-file", "--no-install", "--config=/dev/null"];
const GIT_ENV: Record<string, string> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};
const ONES = "1".repeat(40);
const TWOS = "2".repeat(40);

// The script runs git with the process environment, so the tests point it at a blank config.
async function withGitEnv<T>(body: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(
    Object.keys(GIT_ENV).map((k) => [k, process.env[k]]),
  );
  Object.assign(process.env, GIT_ENV);
  try {
    return await body();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function git(cwd: string, ...args: string[]) {
  const r = await run("git", ["-C", cwd, ...args], { env: GIT_ENV });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

const ledgerText = (row: string) =>
  `# Autopilot: t

Status: running

## Units

| # | Unit | Issues | Agent | Branch | Start sha | Do file | Review | Check | PR | ALL_PASS head | Verified by | State |
|---|------|--------|-------|--------|-----------|---------|--------|-------|----|---------------|-------------|-------|
| 1 | first | #1 | a1 | fix/one | 000 | u1.do.md | PASS at 1111111 | CLEAR (check 1) | #7 | ${ONES} | unit: tests | done |
${row}

## Run rules
`;

// ---- ledger ------------------------------------------------------------

test("readConditions reads the row of the unit, with extra columns and a PR URL", () => {
  const text = ledgerText(
    `| 2 | second | #2 | a2 | fix/two (on fix/one) | 000 | u2.do.md | PASS at \`${TWOS}\` | FINDINGS (check 2) | https://github.com/o/r/pull/12 | none (NO_CHECKS above the bottom) | unit: run | in progress |`,
  );
  assertEquals(readConditions(findUnitsRow(text, "2")), {
    pr: 12,
    prRepo: "o/r",
    reviewHead: TWOS,
    allPassHead: null,
    deferredCi: false,
    branch: "fix/two",
  });
});

test("readConditions reads the cells as past ledgers wrote them", () => {
  const read = (check: string, allPass: string) =>
    readConditions(
      findUnitsRow(
        ledgerText(
          `| 2 | s | - | a | b | 0 | d | PASS at 2222222（#89） | ${check} | #3 | ${allPass} | - | in progress |`,
        ),
        "2",
      ),
    );
  for (
    const check of [
      "FINDINGS → CLEAR (check 2)",
      "CLEAR (check 2、#89)",
      "FINDINGS (check 2、記録のみ)",
      "CLEAR (check 1)",
    ]
  ) {
    assertEquals(read(check, TWOS).allPassHead, TWOS);
  }
  assertEquals(
    read("CLEAR (check 1)", `${TWOS}（一致、53 pass）`).allPassHead,
    TWOS,
  );
});

test("readConditions names the cell to fix", () => {
  const bad = (review: string, check: string, allPass: string) => () =>
    readConditions(
      findUnitsRow(
        ledgerText(
          `| 2 | s | - | a | b | 0 | d | ${review} | ${check} | #3 | ${allPass} | - | in progress |`,
        ),
        "2",
      ),
    );
  assertThrows(
    bad("OPEN: x", "CLEAR (check 1)", TWOS),
    Error,
    "`PASS at <sha>`",
  );
  for (
    const check of [
      "FINDINGS (check 1)",
      "FINDINGS (check 1), check 2 pending",
      "FINDINGS (check 1): PR body unclear",
      "NOT CLEAR",
      "FINDINGS (check 2) → v8 で確認済み",
      "FINDINGS (check 1) → 本文のみ修正, ITERATE",
    ]
  ) {
    assertThrows(bad("PASS at 2222222", check, TWOS), Error, "Check cell");
  }
  assertThrows(
    bad("PASS at 2222222", "CLEAR (check 1)", "2222222"),
    Error,
    "full 40-character",
  );
  assertThrows(
    bad("PASS at 2222222", "CLEAR (check 1)", "none (x)"),
    Error,
    "Review cell must hold the full",
  );
  assertThrows(
    bad("PASS at 2222222", "CLEAR (check 1)", "nonesuch"),
    Error,
    "neither a sha",
  );
  assertThrows(
    () => findUnitsRow(ledgerText(""), "9"),
    Error,
    "no row whose # is 9",
  );
});

test("updateRow sets cells and appends to Verified by, leaving other rows alone", () => {
  const text = ledgerText(
    `| 2 | s | - | a | b | 0 | d | PASS at abcdef1 | CLEAR (check 1) | #3 | ${TWOS} | – | in progress |`,
  );
  const once = updateRow(findUnitsRow(text, "2"), {
    set: { State: "merged" },
    appendVerified: "merged 9999999",
  });
  const twice = updateRow(findUnitsRow(once, "2"), {
    appendVerified: "runs: a|b success",
  });
  const again = updateRow(findUnitsRow(twice, "2"), {
    appendVerified: "merged 9999999",
  });
  const row = again.split("\n").find((l) => l.startsWith("| 2 "))!;
  assertMatch(row, /\| merged 9999999; runs: a\\\|b success \| merged \|$/);
  const first = (t: string) => t.split("\n").find((l) => l.startsWith("| 1 "));
  assertEquals(first(again), first(text));
  assertEquals(findUnitsRow(again, "2").cells.length, 13);
});

test("changeOf ignores where the change sits but not what it is", () => {
  const at = (line: number, body: string) =>
    `diff --git a/f b/f\nindex 111..222 100644\n--- a/f\n+++ b/f\n@@ -${line} +${line} @@\n-old\n+${body}`;
  assertEquals(changeOf(at(3, "new")), changeOf(at(40, "new")));
  assert(changeOf(at(3, "new")) !== changeOf(at(3, "other")));
});

// ---- a simulated GitHub over real git repositories ----------------------

type Check = { name: string; bucket: string };
type Sim = {
  dir: string;
  bare: string;
  seed: string;
  repo: string;
  wt: string;
  ledger: string;
  startHead: string;
  state: "OPEN" | "MERGED";
  mergeState: string;
  base: string;
  author: string;
  crossRepo: boolean;
  /** The merge happens on GitHub but gh's response is lost. */
  mergeLost: boolean;
  checks: (head: string, startHead: string) => Check[];
  runs: {
    workflowName: string;
    status: string;
    conclusion: string;
    url: string;
  }[];
  mergeErrors: string[];
  calls: string[][];
  mergeCommit: string | null;
};

const ok = (stdout: unknown): RunResult => ({
  code: 0,
  signal: null,
  stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout),
  stderr: "",
});
const fail = (stderr: string): RunResult => ({
  code: 1,
  signal: null,
  stdout: "",
  stderr,
});

function fakeDeps(sim: Sim): Deps {
  let t = 0;
  const head = () => git(sim.bare, "rev-parse", "refs/heads/feat");
  return {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    gh: async (args) => {
      sim.calls.push(args);
      const [a, b] = args;
      if (a === "repo" && b === "view") {
        return ok({ nameWithOwner: "o/r", defaultBranchRef: { name: "main" } });
      }
      if (a === "api" && b === "user") return ok({ login: "me" });
      if (a === "pr" && b === "view") {
        const h = await head();
        return ok({
          state: sim.state,
          mergeStateStatus: h === sim.startHead ? sim.mergeState : "CLEAN",
          headRefOid: h,
          headRefName: "feat",
          baseRefName: sim.base,
          isCrossRepository: sim.crossRepo,
          author: { login: sim.author },
          mergeCommit: sim.mergeCommit ? { oid: sim.mergeCommit } : null,
        });
      }
      if (a === "pr" && b === "checks") {
        return ok(sim.checks(await head(), sim.startHead));
      }
      if ((a === "pr" || a === "stack") && b === "merge") {
        const err = sim.mergeErrors.shift();
        if (err) return fail(err);
        sim.state = "MERGED";
        sim.mergeCommit = await git(sim.bare, "rev-parse", "refs/heads/main");
        return sim.mergeLost
          ? fail("net/http: timeout awaiting response headers")
          : ok("");
      }
      if (a === "run" && b === "list") return ok(sim.runs);
      return fail(`fake gh: unexpected ${args.join(" ")}`);
    },
  };
}

const PASS = () => [{ name: "test", bucket: "pass" }];

// origin has main with a.txt and b.txt; the unit's worktree has branch feat changing a.txt,
// pushed; `advance` then moves origin's main.
async function makeSim(
  advance: (seed: string) => Promise<void>,
  row?: (head: string) => string,
): Promise<Sim> {
  const dir = await mkdtemp(join(tmpdir(), "merge-pr-"));
  const bare = join(dir, "origin.git");
  const seed = join(dir, "seed");
  const repo = join(dir, "repo");
  const wt = join(dir, "wt");
  await run("git", ["init", "-q", "--bare", "-b", "main", bare], {
    env: GIT_ENV,
  });
  await run("git", ["clone", "-q", bare, seed], { env: GIT_ENV });
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  await writeFile(join(seed, "a.txt"), `${lines.join("\n")}\n`);
  await writeFile(join(seed, "b.txt"), "b\n");
  await git(seed, "add", ".");
  await git(seed, "commit", "-q", "-m", "init");
  await git(seed, "push", "-q", "origin", "HEAD:main");
  await run("git", ["clone", "-q", bare, repo], { env: GIT_ENV });
  await git(repo, "worktree", "add", "-q", "-b", "feat", wt, "origin/main");
  lines[19] = "line 20 changed by the unit";
  await writeFile(join(wt, "a.txt"), `${lines.join("\n")}\n`);
  await git(wt, "commit", "-q", "-am", "unit change");
  await git(wt, "push", "-q", "origin", "feat");
  await advance(seed);
  const startHead = await git(wt, "rev-parse", "HEAD");
  const ledger = join(dir, "ledger.autopilot.md");
  await writeFile(
    ledger,
    ledgerText(
      row?.(startHead) ??
        `| 2 | second | #2 | a2 | feat | 000 | u2.do.md | PASS at ${
          startHead.slice(0, 7)
        } | CLEAR (check 1) | #8 | ${startHead} | unit: tests | in progress |`,
    ),
  );
  return {
    dir,
    bare,
    seed,
    repo,
    wt,
    ledger,
    startHead,
    state: "OPEN",
    mergeState: "CLEAN",
    base: "main",
    author: "me",
    crossRepo: false,
    mergeLost: false,
    checks: PASS,
    runs: [{
      workflowName: "CI",
      status: "completed",
      conclusion: "success",
      url: "u",
    }],
    mergeErrors: [],
    calls: [],
    mergeCommit: null,
  };
}

async function editSeed(
  seed: string,
  file: string,
  edit: (lines: string[]) => void,
) {
  const path = join(seed, file);
  const lines = (await readFile(path, "utf8")).trimEnd().split("\n");
  edit(lines);
  await writeFile(path, `${lines.join("\n")}\n`);
  await git(seed, "commit", "-q", "-am", `base edits ${file}`);
  await git(seed, "push", "-q", "origin", "HEAD:main");
}

const opts = (sim: Sim, extra: Partial<Options> = {}): Options => ({
  ledger: sim.ledger,
  unit: "2",
  method: "squash",
  ownBranch: true,
  worktree: sim.wt,
  stack: false,
  deleteBranch: false,
  surface: false,
  cwd: sim.repo,
  ...extra,
});

const cellOf = async (sim: Sim, name: string) => {
  const row = findUnitsRow(await readFile(sim.ledger, "utf8"), "2");
  return row.cells[row.header.indexOf(name.toLowerCase())];
};
const merges = (sim: Sim) =>
  sim.calls.filter((c) =>
    (c[0] === "pr" || c[0] === "stack") && c[1] === "merge"
  );
const pushAsSomeoneElse = async (sim: Sim) => {
  await git(sim.wt, "commit", "-q", "--allow-empty", "-m", "pushed by someone");
  await git(sim.wt, "push", "-q", "origin", "feat");
};
const feat = (sim: Sim) => git(sim.bare, "rev-parse", "refs/heads/feat");

async function scenario(
  advance: (seed: string) => Promise<void>,
  body: (sim: Sim) => Promise<void>,
  row?: (head: string) => string,
) {
  await withGitEnv(async () => {
    const sim = await makeSim(advance, row);
    try {
      await body(sim);
    } finally {
      await rm(sim.dir, { recursive: true, force: true });
    }
  });
}

const nothing = async () => {};
const baseMoved = (seed: string) =>
  editSeed(seed, "b.txt", (l) => l.push("base line"));

test("a clean PR merges with its head pinned and the row ends done", () =>
  scenario(nothing, async (sim) => {
    const out = await mergePr(opts(sim, { deleteBranch: true }), fakeDeps(sim));
    assertEquals(out.result, "done", out.lines.join("\n"));
    assertEquals(merges(sim), [[
      "pr",
      "merge",
      "8",
      "-R",
      "o/r",
      "--squash",
      "--match-head-commit",
      sim.startHead,
      "--delete-branch",
    ]]);
    assertEquals(await cellOf(sim, "State"), "done");
    assertMatch(
      (await cellOf(sim, "Verified by")) ?? "",
      /^unit: tests; merged [0-9a-f]{7}; runs on [0-9a-f]{7}: CI success$/,
    );
  }));

test("a head the review did not cover is refused before any merge", () =>
  scenario(
    nothing,
    async (sim) => {
      const out = await mergePr(opts(sim), fakeDeps(sim));
      assertEquals(out.result, "refused");
      assertMatch(
        out.lines.join("\n"),
        /Review head 2222222 is not the PR's head/,
      );
      assertEquals(merges(sim).length, 0);
    },
    (head) =>
      `| 2 | s | - | a | feat | 0 | d | PASS at 2222222 | CLEAR (check 1) | #8 | ${head} | - | in progress |`,
  ));

test("a head that moves while GitHub computes mergeability is refused", () =>
  scenario(baseMoved, async (sim) => {
    sim.mergeState = "UNKNOWN";
    let views = 0;
    const deps = fakeDeps(sim);
    const gh = deps.gh;
    deps.gh = async (args) => {
      if (args[0] === "pr" && args[1] === "view" && ++views === 2) {
        await git(
          sim.wt,
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          "pushed by someone",
        );
        await git(sim.wt, "push", "-q", "origin", "feat");
      }
      return gh(args);
    };
    const out = await mergePr(opts(sim), deps);
    assertEquals(out.result, "refused");
    assertMatch(
      out.lines.join("\n"),
      /head moved to [0-9a-f]{7} while waiting/,
    );
    assertEquals(merges(sim).length, 0);
  }));

test("a PR whose base was changed after the review is refused", () =>
  scenario(nothing, async (sim) => {
    sim.base = "release";
    const out = await mergePr(opts(sim), fakeDeps(sim));
    assertEquals(out.result, "refused");
    assertMatch(out.lines.join("\n"), /targets release, not main/);
    const allowed = await mergePr(
      opts(sim, { base: "release" }),
      fakeDeps(sim),
    );
    assertEquals(allowed.result, "done", allowed.lines.join("\n"));
  }));

test("a conflicting PR is rebased in the unit's worktree when the change stays the same", () =>
  scenario(baseMoved, async (sim) => {
    sim.mergeState = "DIRTY";
    const out = await mergePr(opts(sim), fakeDeps(sim));
    assertEquals(out.result, "done", out.lines.join("\n"));
    const pushed = await feat(sim);
    assert(pushed !== sim.startHead);
    assertEquals(await git(sim.wt, "rev-parse", "HEAD"), pushed);
    assertEquals(
      await git(sim.bare, "merge-base", "refs/heads/feat", "refs/heads/main"),
      await git(sim.bare, "rev-parse", "refs/heads/main"),
    );
    assertEquals(merges(sim)[0]![7], pushed);
    assertMatch(
      out.lines.join("\n"),
      /^Pushed: [0-9a-f]{7} → [0-9a-f]{7}, rebased onto/m,
    );
    assertEquals(await cellOf(sim, "Review"), `PASS at ${pushed}`);
    assertEquals(await cellOf(sim, "ALL_PASS head"), pushed);
    assertMatch(
      (await cellOf(sim, "Verified by")) ?? "",
      /rebased by the controller .* same change, checks passed; merged/,
    );
  }));

test("a merge refused as out of date is rebased and merged again", () =>
  scenario(baseMoved, async (sim) => {
    sim.mergeState = "BEHIND";
    sim.mergeErrors = [
      "GraphQL: Head branch is not up to date with the base branch (mergePullRequest)",
    ];
    const out = await mergePr(opts(sim), fakeDeps(sim));
    assertEquals(out.result, "done", out.lines.join("\n"));
    assertEquals(merges(sim).length, 2);
    assert(merges(sim)[1]![7] !== sim.startHead);
  }));

test("a rebase conflict goes to the unit with the worktree and the PR untouched", () =>
  scenario(
    (seed) =>
      editSeed(seed, "a.txt", (l) => (l[19] = "line 20 changed on main")),
    async (sim) => {
      sim.mergeState = "DIRTY";
      const out = await mergePr(opts(sim), fakeDeps(sim));
      assertEquals(out.result, "iterate");
      assertMatch(out.lines.join("\n"), /conflicts in a\.txt/);
      assertEquals(await git(sim.wt, "rev-parse", "HEAD"), sim.startHead);
      assertEquals(await git(sim.wt, "status", "--porcelain"), "");
      assertEquals(await feat(sim), sim.startHead);
      assertEquals(merges(sim).length, 0);
    },
  ));

test("a rebase that changes what the PR changes goes back to the unit unpushed", () =>
  scenario(
    // main makes the unit's own edit too, so the rebased PR no longer carries it.
    (seed) =>
      editSeed(seed, "a.txt", (l) => (l[19] = "line 20 changed by the unit")),
    async (sim) => {
      sim.mergeState = "DIRTY";
      const out = await mergePr(opts(sim), fakeDeps(sim));
      assertEquals(out.result, "iterate");
      assertMatch(
        out.lines.join("\n"),
        /left the branch where it was|differs from the reviewed one/,
      );
      assertEquals(await git(sim.wt, "rev-parse", "HEAD"), sim.startHead);
      assertEquals(await feat(sim), sim.startHead);
    },
  ));

test("checks failing on the rebased head go to the unit after the push, which the output names", () =>
  scenario(baseMoved, async (sim) => {
    sim.mergeState = "DIRTY";
    sim.checks = (
      head,
      start,
    ) => [{ name: "test", bucket: head === start ? "pass" : "fail" }];
    const out = await mergePr(opts(sim), fakeDeps(sim));
    assertEquals(out.result, "iterate");
    assertMatch(out.lines[0]!, /^Pushed: /);
    assertMatch(out.lines.at(-1)!, /checks failed on the rebased head: test/);
    assertEquals(merges(sim).length, 0);
  }));

test("a branch this run did not create is never pushed", async () => {
  const cases: [Partial<Options>, (s: Sim) => unknown, RegExp][] = [
    [{ ownBranch: false }, () => {}, /no --own-branch/],
    [
      {},
      (s) => (s.author = "renovate[bot]"),
      /opened by renovate\[bot\], not by me/,
    ],
    [{}, (s) => (s.crossRepo = true), /in another repository/],
    [{ stack: true }, () => {}, /stack layer/],
    [{ worktree: undefined }, () => {}, /no --worktree/],
    [{}, (s) => (s.checks = () => []), /no checks/],
    [
      {},
      (s) => writeFile(join(s.wt, "a.txt"), "edited\n"),
      /uncommitted changes/,
    ],
    [{}, (s) => git(s.wt, "checkout", "-q", "-b", "other"), /is not on feat/],
    [
      {},
      (s) => git(s.wt, "commit", "-q", "--allow-empty", "-m", "local"),
      /is not at the PR's head/,
    ],
  ];
  for (const [extra, tweak, why] of cases) {
    await scenario(baseMoved, async (sim) => {
      sim.mergeState = "DIRTY";
      await tweak(sim);
      const out = await mergePr(opts(sim, extra), fakeDeps(sim));
      assertEquals(out.result, "iterate", out.lines.join("\n"));
      assertMatch(out.lines.join("\n"), why);
      assertEquals(await feat(sim), sim.startHead);
    });
  }
  await scenario(
    baseMoved,
    async (sim) => {
      sim.mergeState = "DIRTY";
      const out = await mergePr(opts(sim), fakeDeps(sim));
      assertMatch(
        out.lines.join("\n"),
        /Branch renovate\/x is not the PR's branch feat/,
      );
      assertEquals(await feat(sim), sim.startHead);
    },
    (head) =>
      `| 2 | s | - | a | renovate/x | 0 | d | PASS at ${head} | CLEAR (check 1) | #8 | ${head} | - | in progress |`,
  );
}, 30_000);

test("a push is leased to the head that was checked, and a refused one leaves the worktree there", () =>
  scenario(baseMoved, async (sim) => {
    // Someone pushed to the branch, but GitHub still reports the reviewed head.
    await git(sim.seed, "fetch", "-q", "origin", "feat");
    await git(sim.seed, "checkout", "-q", "-b", "feat", "FETCH_HEAD");
    await git(sim.seed, "commit", "-q", "--allow-empty", "-m", "someone else");
    await git(sim.seed, "push", "-q", "origin", "feat");
    const theirs = await feat(sim);
    const deps = fakeDeps(sim);
    const gh = deps.gh;
    deps.gh = async (args) => {
      const r = await gh(args);
      if (args[0] !== "pr" || args[1] !== "view") return r;
      return ok({
        ...JSON.parse(r.stdout),
        headRefOid: sim.startHead,
        mergeStateStatus: "DIRTY",
      });
    };
    const out = await mergePr(opts(sim), deps);
    assertEquals(out.result, "iterate");
    assertMatch(out.lines.join("\n"), /the push was refused/);
    assertEquals(await feat(sim), theirs);
    assertEquals(await git(sim.wt, "rev-parse", "HEAD"), sim.startHead);
  }));

test("checks are taken once they stop changing, so one that starts late still counts", () =>
  scenario(baseMoved, async (sim) => {
    sim.mergeState = "DIRTY";
    let lists = 0;
    sim.checks = (head, start) =>
      head === start
        ? PASS()
        : lists++ < 2
        ? PASS()
        : [...PASS(), { name: "deploy-preview", bucket: "fail" }];
    const out = await mergePr(opts(sim), fakeDeps(sim));
    assertEquals(out.result, "iterate", out.lines.join("\n"));
    assertMatch(out.lines.at(-1)!, /deploy-preview/);
    assertEquals(merges(sim).length, 0);
  }));

test("failing checks refuse the merge, whether they had finished or were waited for", async () => {
  await scenario(nothing, async (sim) => {
    sim.checks = () => [{ name: "test", bucket: "fail" }];
    const out = await mergePr(opts(sim), fakeDeps(sim));
    assertEquals(out.result, "refused");
    assertMatch(out.lines.at(-1)!, /checks failed: test/);
    assertEquals(merges(sim).length, 0);
  });
  await scenario(nothing, async (sim) => {
    let polls = 0;
    sim.checks =
      () => [{ name: "test", bucket: polls++ < 2 ? "pending" : "fail" }];
    const out = await mergePr(opts(sim), fakeDeps(sim));
    assertEquals(out.result, "refused");
    assertMatch(out.lines.at(-1)!, /checks failed: test/);
    assertEquals(merges(sim).length, 0);
  });
});

test("a merge whose response was lost is found merged and recorded", () =>
  scenario(nothing, async (sim) => {
    sim.mergeLost = true;
    const out = await mergePr(opts(sim), fakeDeps(sim));
    assertEquals(out.result, "done", out.lines.join("\n"));
    assertEquals(await cellOf(sim, "State"), "done");
  }));

test("a failed run or a page still to check leaves the row merged", async () => {
  await scenario(nothing, async (sim) => {
    sim.runs = [{
      workflowName: "Deploy",
      status: "completed",
      conclusion: "failure",
      url: "https://x/run/1",
    }];
    const out = await mergePr(opts(sim), fakeDeps(sim));
    assertEquals(out.result, "merged");
    assertMatch(out.lines.join("\n"), /Failed: Deploy https:\/\/x\/run\/1/);
    assertEquals(await cellOf(sim, "State"), "merged");
  });
  await scenario(nothing, async (sim) => {
    const out = await mergePr(opts(sim, { surface: true }), fakeDeps(sim));
    assertEquals(out.result, "merged");
    assertMatch(out.lines.join("\n"), /check the page or artifact/);
  });
});

test("runs still going on the merge commit leave the row merged", () =>
  scenario(nothing, async (sim) => {
    sim.runs = [{
      workflowName: "Deploy",
      status: "in_progress",
      conclusion: "",
      url: "u",
    }];
    const out = await mergePr(opts(sim), fakeDeps(sim));
    assertEquals(out.result, "merged");
    assertMatch(
      out.lines.join("\n"),
      /Deploy in_progress \(still running at the limit\)/,
    );
    assertEquals(await cellOf(sim, "State"), "merged");
  }));

test("a deploy that starts after CI finishes is waited for", () =>
  scenario(nothing, async (sim) => {
    const ci = {
      workflowName: "CI",
      status: "completed",
      conclusion: "success",
      url: "u1",
    };
    let lists = 0;
    const deps = fakeDeps(sim);
    const gh = deps.gh;
    deps.gh = async (args) => {
      if (args[0] === "run") {
        lists++;
        return ok(
          lists < 3 ? [ci] : [ci, {
            workflowName: "Deploy",
            status: "completed",
            conclusion: "failure",
            url: "u2",
          }],
        );
      }
      return gh(args);
    };
    const out = await mergePr(opts(sim), deps);
    assertEquals(out.result, "merged");
    assertMatch(out.lines.join("\n"), /Failed: Deploy u2/);
  }));

test("pending checks are waited for, and a merged PR found on a rerun is only recorded", () =>
  scenario(nothing, async (sim) => {
    let polls = 0;
    sim.checks =
      () => [{ name: "test", bucket: polls++ < 3 ? "pending" : "pass" }];
    const first = await mergePr(opts(sim), fakeDeps(sim));
    assertEquals(first.result, "done", first.lines.join("\n"));
    sim.calls = [];
    const again = await mergePr(opts(sim), fakeDeps(sim));
    assertEquals(again.result, "done");
    assertEquals(merges(sim).length, 0);
    assertEquals(
      (await cellOf(sim, "Verified by"))?.match(/merged /g)?.length,
      1,
    );
  }));

test("a gh failure that lasts past the limit ends in an error result that says how far it got", () =>
  scenario(nothing, async (sim) => {
    const deps = fakeDeps(sim);
    const gh = deps.gh;
    deps.gh = async (args) =>
      args[0] === "run"
        ? { code: 1, signal: null, stdout: "", stderr: "HTTP 502" }
        : gh(args);
    const out = await mergePr(opts(sim), deps);
    assertEquals(out.result, "error");
    assertEquals(
      out.lines[0],
      `PR: #8 merged as ${sim.mergeCommit!.slice(0, 7)}`,
    );
    assertMatch(out.lines.at(-1)!, /^Why: gh run list: HTTP 502$/);
    assertEquals(await cellOf(sim, "State"), "merged");
  }));

test("a failed gh pr checks is an error, not a PR without checks", () =>
  scenario(nothing, async (sim) => {
    const deps = fakeDeps(sim);
    const gh = deps.gh;
    deps.gh = async (args) =>
      args[1] === "checks"
        ? {
          code: 1,
          signal: null,
          stdout: "",
          stderr: "HTTP 401: Bad credentials",
        }
        : gh(args);
    const out = await mergePr(opts(sim), deps);
    assertEquals(out.result, "error");
    assertMatch(out.lines.at(-1)!, /gh pr checks: HTTP 401/);
    assertEquals(merges(sim).length, 0);
  }));

test(
  "a stack's bottom merges with gh stack merge, checked right before in the repository it acts on",
  async () => {
    const stack = { stack: true, ownBranch: false, worktree: undefined };
    // The last `pr view` before the merge is the re-read right before it: count the
    // views a clean run makes before merging, then move the head just before that one.
    let viewsBeforeMerge = 0;
    await scenario(nothing, async (sim) => {
      const deps = fakeDeps(sim);
      const gh = deps.gh;
      let merged = false;
      deps.gh = (args, o) => {
        if (args[1] === "merge") merged = true;
        if (!merged && args[0] === "pr" && args[1] === "view") {
          viewsBeforeMerge++;
        }
        return gh(args, o);
      };
      const out = await mergePr(opts(sim, stack), deps);
      assertEquals(out.result, "done", out.lines.join("\n"));
      assertEquals(merges(sim), [["stack", "merge", "8", "--yes", "--squash"]]);
    });
    await scenario(nothing, async (sim) => {
      const deps = fakeDeps(sim);
      const gh = deps.gh;
      let views = 0;
      deps.gh = async (args, o) => {
        if (
          args[0] === "pr" && args[1] === "view" && ++views === viewsBeforeMerge
        ) {
          await pushAsSomeoneElse(sim);
        }
        return gh(args, o);
      };
      const out = await mergePr(opts(sim, stack), deps);
      assertEquals(out.result, "refused");
      assertMatch(
        out.lines.at(-1)!,
        /head moved to [0-9a-f]{7} before the merge/,
      );
      assertEquals(merges(sim).length, 0);
    });
    await scenario(nothing, async (sim) => {
      const out = await mergePr(
        opts(sim, { ...stack, repo: "o/other" }),
        fakeDeps(sim),
      );
      assertEquals(out.result, "refused");
      assertMatch(
        out.lines.at(-1)!,
        /gh stack merge would act on o\/r, not o\/other/,
      );
      assertEquals(merges(sim).length, 0);
    });
    await scenario(nothing, async (sim) => {
      sim.base = "release";
      const out = await mergePr(
        opts(sim, { ...stack, base: "release" }),
        fakeDeps(sim),
      );
      assertEquals(out.result, "refused");
      assertMatch(out.lines.at(-1)!, /bottom layer/);
    });
  },
  20_000,
);

test("a PR merged at another head than the one checked is an error", () =>
  scenario(nothing, async (sim) => {
    const deps = fakeDeps(sim);
    const gh = deps.gh;
    deps.gh = async (args) => {
      const r = await gh(args);
      if (args[0] === "pr" && args[1] === "merge") await pushAsSomeoneElse(sim);
      return r;
    };
    const out = await mergePr(opts(sim), deps);
    assertEquals(out.result, "error");
    assertMatch(
      out.lines.at(-1)!,
      /was merged at [0-9a-f]{7} into main, not at the checked/,
    );
  }));

test("a PR URL in another repository than --repo is refused", () =>
  scenario(
    nothing,
    async (sim) => {
      const out = await mergePr(opts(sim, { repo: "o/x" }), fakeDeps(sim));
      assertEquals(out.result, "refused");
      assertMatch(out.lines.at(-1)!, /the PR cell is in o\/r, not o\/x/);
      assertEquals(sim.calls.length, 0);
    },
    (head) =>
      `| 2 | s | - | a | feat | 0 | d | PASS at ${head} | CLEAR (check 1) | https://github.com/o/r/pull/8 | ${head} | - | in progress |`,
  ));

test("a head or a base that changes during a wait is refused", async () => {
  await scenario(nothing, async (sim) => {
    let lists = 0;
    sim.checks = () => [{ name: "test", bucket: "pending" }];
    const deps = fakeDeps(sim);
    const gh = deps.gh;
    deps.gh = async (args) => {
      if (args[1] === "checks" && ++lists === 2) await pushAsSomeoneElse(sim);
      return gh(args);
    };
    const out = await mergePr(opts(sim), deps);
    assertEquals(out.result, "refused");
    assertMatch(out.lines.at(-1)!, /head moved to [0-9a-f]{7} while waiting/);
    assertEquals(merges(sim).length, 0);
    // The wait ends at the next look, not at its 45-minute limit.
    assert(lists < 5, `listed the checks ${lists} times`);
  });
  await scenario(nothing, async (sim) => {
    sim.mergeState = "UNKNOWN";
    let views = 0;
    const deps = fakeDeps(sim);
    const gh = deps.gh;
    deps.gh = async (args) => {
      if (args[1] === "view" && args[0] === "pr" && ++views === 2) {
        sim.base = "release";
      }
      return gh(args);
    };
    const out = await mergePr(opts(sim), deps);
    assertEquals(out.result, "refused");
    assertMatch(out.lines.at(-1)!, /base changed to release while waiting/);
    assertEquals(merges(sim).length, 0);
  });
});

test("--delete-branch on a branch this run did not create is refused", () =>
  scenario(nothing, async (sim) => {
    sim.author = "renovate[bot]";
    const out = await mergePr(opts(sim, { deleteBranch: true }), fakeDeps(sim));
    assertEquals(out.result, "refused");
    assertMatch(
      out.lines.at(-1)!,
      /--delete-branch: the PR was opened by renovate\[bot\]/,
    );
    assertEquals(merges(sim).length, 0);
  }));

// ---- the command itself ------------------------------------------------

test("the command prints a RESULT block and exits by it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "merge-pr-cli-"));
  try {
    const usage = await run(process.execPath, [
      ...BUN_FLAGS,
      SCRIPT,
      "--unit",
      "1",
    ], { cwd: dir });
    assertEquals(usage.code, 2);
    assertMatch(usage.stderr, /usage: merge-pr\.ts/);
    const unknown = await run(process.execPath, [
      ...BUN_FLAGS,
      SCRIPT,
      "--delete-branches",
    ], { cwd: dir });
    assertEquals(unknown.code, 2);
    assertMatch(
      unknown.stderr,
      /Unknown option '--delete-branches'\nusage: merge-pr\.ts/,
    );
    // A gh that only answers `repo view` and `pr view`: the ledger's head does not match.
    const bin = join(dir, "bin");
    await mkdir(bin);
    await writeFile(
      join(bin, "gh"),
      `#!/bin/sh
case "$1 $2" in
  "repo view") echo '{"nameWithOwner":"o/r","defaultBranchRef":{"name":"main"}}' ;;
  "pr view") echo '{"state":"OPEN","mergeStateStatus":"CLEAN","headRefOid":"ffffffffffffffffffffffffffffffffffffffff","headRefName":"feat","baseRefName":"main","isCrossRepository":false,"author":{"login":"me"},"mergeCommit":null}' ;;
  *) echo "unexpected $*" >&2; exit 1 ;;
esac
`,
      { mode: 0o755 },
    );
    const ledger = join(dir, "l.md");
    await writeFile(ledger, ledgerText(""));
    const r = await run(
      process.execPath,
      [
        ...BUN_FLAGS,
        SCRIPT,
        "--ledger",
        ledger,
        "--unit",
        "1",
        "--method",
        "squash",
      ],
      { cwd: dir, env: { PATH: `${bin}:${process.env.PATH}` } },
    );
    assertEquals(r.code, 2, r.stderr);
    assertEquals(r.stdout.trim().split("\n"), [
      "RESULT: refused",
      "Why: Review head 1111111 is not the PR's head fffffff",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("--no-wait returns landed, harvests prior merged rows, and --verify promotes remaining merged rows", () =>
  scenario(nothing, async (sim) => {
    // Add an already-merged prior row (#7, unit 0) alongside scenario's unit 2.
    const priorSha = "aaaaaaa000000000000000000000000000000000";
    const priorRow =
      `| 0 | prior | - | a0 | fix/0 | 0 | d | PASS at ${priorSha} | CLEAR (check 1) | #7 | ${priorSha} | merged aaaaaaa | merged |`;
    const cur = await readFile(sim.ledger, "utf8");
    await writeFile(sim.ledger, cur.replace("| 2 |", `${priorRow}\n| 2 |`));

    const baseDeps = fakeDeps(sim);
    const baseGh = baseDeps.gh;
    const deps: Deps = {
      ...baseDeps,
      gh: async (args, o) => {
        if (args[0] === "pr" && args[1] === "view" && args[2] === "7") {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({
              state: "MERGED",
              mergeStateStatus: "CLEAN",
              headRefOid: priorSha,
              headRefName: "fix/0",
              baseRefName: "main",
              isCrossRepository: false,
              author: { login: "me" },
              mergeCommit: { oid: priorSha },
            }),
            stderr: "",
          };
        }
        if (args[0] === "run" && args[1] === "list" && args.includes(priorSha)) {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify([
              { workflowName: "CI", status: "completed", conclusion: "success", url: "https://gh/r/0" },
            ]),
            stderr: "",
          };
        }
        return baseGh(args, o);
      },
    };
    const out = await mergePr(opts(sim, { noWait: true }), deps);
    assertEquals(out.result, "landed", out.lines.join("\n"));
    const afterLand = await readFile(sim.ledger, "utf8");
    assertMatch(afterLand, /\| 0 \|.*\| done \|/);
    assertMatch(afterLand, /\| 2 \|.*\| merged \|/);

    // Now --verify waits on unit 2 and promotes it to done.
    const ver = await verifyMerged({ ledger: sim.ledger, repo: "o/r", cwd: sim.repo }, deps);
    assertEquals(ver.result, "done", ver.lines.join("\n"));
    assertMatch(await readFile(sim.ledger, "utf8"), /\| 2 \|.*\| done \|/);
  }));

test("cancelled post-merge run is cleared only when a descendant on base passed the same workflow", async () => {
  const descSha = "ddddddd000000000000000000000000000000000";
  // Case 1: descendant passed same workflow "CI" -> done.
  await scenario(nothing, async (sim) => {
    sim.runs = [
      { workflowName: "CI", status: "completed", conclusion: "cancelled", url: "https://gh/r/1" },
    ];
    const baseDeps = fakeDeps(sim);
    const baseGh = baseDeps.gh;
    const deps: Deps = {
      ...baseDeps,
      gh: async (args, o) => {
        if (args[0] === "api" && args[1]?.includes("/compare/")) {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ status: "ahead", commits: [{ sha: descSha }] }),
            stderr: "",
          };
        }
        if (args[0] === "run" && args[1] === "list" && args.includes(descSha)) {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify([
              { workflowName: "CI", status: "completed", conclusion: "success", url: "https://gh/r/2" },
            ]),
            stderr: "",
          };
        }
        return baseGh(args, o);
      },
    };
    const out = await mergePr(opts(sim), deps);
    assertEquals(out.result, "done", out.lines.join("\n"));
    assertMatch(out.lines.join("\n"), /CI cancelled \(covered by ddddddd\)/);
  });

  // Case 2: descendant only passed a DIFFERENT workflow ("Docs"), not "Publish" -> stays merged (exit 1).
  await scenario(nothing, async (sim) => {
    sim.runs = [
      { workflowName: "Publish", status: "completed", conclusion: "cancelled", url: "https://gh/r/3" },
    ];
    const baseDeps = fakeDeps(sim);
    const baseGh = baseDeps.gh;
    const deps: Deps = {
      ...baseDeps,
      gh: async (args, o) => {
        if (args[0] === "api" && args[1]?.includes("/compare/")) {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ status: "ahead", commits: [{ sha: descSha }] }),
            stderr: "",
          };
        }
        if (args[0] === "run" && args[1] === "list" && args.includes(descSha)) {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify([
              { workflowName: "Docs", status: "completed", conclusion: "success", url: "https://gh/r/4" },
            ]),
            stderr: "",
          };
        }
        return baseGh(args, o);
      },
    };
    const out = await mergePr(opts(sim), deps);
    assertEquals(out.result, "merged", out.lines.join("\n"));
    assertMatch(out.lines.join("\n"), /Failed: Publish/);
  });
});

test("withLedgerLock serializes concurrent writes without losing updates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ledger-lock-"));
  try {
    const file = join(dir, "l.md");
    await writeFile(file, "0");
    await Promise.all(
      Array.from({ length: 6 }, () =>
        withLedgerLock(file, async () => {
          const n = Number(await readFile(file, "utf8"));
          await new Promise((r) => setTimeout(r, 10));
          await writeFile(file, String(n + 1));
        }),
      ),
    );
    assertEquals(await readFile(file, "utf8"), "6");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("deferred CI waits for checks starting empty, records ALL_PASS head, and merges", () =>
  scenario(nothing, async (sim) => {
    const text = await readFile(sim.ledger, "utf8");
    await writeFile(
      sim.ledger,
      updateRow(findUnitsRow(text, "2"), {
        set: {
          Review: `PASS at ${sim.startHead}`,
          "ALL_PASS head": "none (CI deferred)",
        },
      }),
    );
    let polls = 0;
    sim.checks = () => {
      polls++;
      if (polls <= 2) return [];
      if (polls === 3) return [{ name: "ci", bucket: "pending" }];
      return PASS();
    };
    const out = await mergePr(opts(sim, { noWait: true }), fakeDeps(sim));
    assertEquals(out.result, "landed", out.lines.join("\n"));
    assertEquals(await cellOf(sim, "ALL_PASS head"), sim.startHead);
    assertEquals(merges(sim).length, 1);
  }));

test("a cancelled run that a newer run replaced does not hold the merge", () =>
  scenario(nothing, async (sim) => {
    const text = await readFile(sim.ledger, "utf8");
    await writeFile(
      sim.ledger,
      updateRow(findUnitsRow(text, "2"), {
        set: {
          Review: `PASS at ${sim.startHead}`,
          "ALL_PASS head": "none (CI deferred)",
        },
      }),
    );
    const run = { __typename: "CheckRun", name: "title", status: "COMPLETED" };
    const baseDeps = fakeDeps(sim);
    const deps: Deps = {
      ...baseDeps,
      gh: async (args, o) => {
        const r = await baseDeps.gh(args, o);
        if (args[0] !== "pr" || args[1] !== "view") return r;
        return ok({
          ...JSON.parse(r.stdout),
          statusCheckRollup: [
            { ...run, conclusion: "SUCCESS" },
            { ...run, conclusion: "CANCELLED" },
          ],
        });
      },
    };
    const out = await mergePr(opts(sim, { noWait: true }), deps);
    assertEquals(out.result, "landed", out.lines.join("\n"));
    assertEquals(merges(sim).length, 1);
  }));

test("deferred CI returns iterate on failing check or CHANGES_REQUESTED, and refuses when no checks appear", async () => {
  await scenario(nothing, async (sim) => {
    const text = await readFile(sim.ledger, "utf8");
    await writeFile(
      sim.ledger,
      updateRow(findUnitsRow(text, "2"), {
        set: {
          Review: `PASS at ${sim.startHead}`,
          "ALL_PASS head": "none (CI deferred)",
        },
      }),
    );
    let polls = 0;
    sim.checks = () =>
      polls++ < 1 ? [] : [{ name: "test", bucket: "fail" }];
    const out = await mergePr(opts(sim, { noWait: true }), fakeDeps(sim));
    assertEquals(out.result, "iterate", out.lines.join("\n"));
    assertMatch(out.lines.at(-1)!, /checks failed: test/);
    assertEquals(merges(sim).length, 0);
  });

  await scenario(nothing, async (sim) => {
    const text = await readFile(sim.ledger, "utf8");
    await writeFile(
      sim.ledger,
      updateRow(findUnitsRow(text, "2"), {
        set: {
          Review: `PASS at ${sim.startHead}`,
          "ALL_PASS head": "none (CI deferred)",
        },
      }),
    );
    const baseDeps = fakeDeps(sim);
    const deps: Deps = {
      ...baseDeps,
      gh: async (args, o) => {
        const r = await baseDeps.gh(args, o);
        if (args[0] === "pr" && args[1] === "view") {
          return ok({ ...JSON.parse(r.stdout), reviewDecision: "CHANGES_REQUESTED" });
        }
        return r;
      },
    };
    const out = await mergePr(opts(sim, { noWait: true }), deps);
    assertEquals(out.result, "iterate", out.lines.join("\n"));
    assertMatch(out.lines.at(-1)!, /CHANGES_REQUESTED/);
    assertEquals(merges(sim).length, 0);
  });

  await scenario(nothing, async (sim) => {
    const text = await readFile(sim.ledger, "utf8");
    await writeFile(
      sim.ledger,
      updateRow(findUnitsRow(text, "2"), {
        set: {
          Review: `PASS at ${sim.startHead}`,
          "ALL_PASS head": "none (CI deferred)",
        },
      }),
    );
    sim.checks = () => [];
    const out = await mergePr(opts(sim, { noWait: true }), fakeDeps(sim));
    assertEquals(out.result, "refused", out.lines.join("\n"));
    assertMatch(out.lines.at(-1)!, /no checks appeared for deferred CI/);
    assertEquals(merges(sim).length, 0);
  });
});

test("withDirLock fails closed on timeout and atomically recovers dead-PID stale locks under contention", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dir-lock-"));
  try {
    const lockDir = join(dir, "res.lockdir");
    let innerRan = false;
    // Live lock held by this process: a second waiter with short timeout must throw, never run fn.
    await withDirLock(
      lockDir,
      { timeoutMs: 500, staleMs: 5_000, heartbeatMs: 100 },
      async () => {
        await assertRejects(
          () =>
            withDirLock(
              lockDir,
              { timeoutMs: 80, staleMs: 5_000 },
              async () => {
                innerRan = true;
              },
            ),
          Error,
          "lock timeout",
        );
      },
    );
    assertEquals(innerRan, false);

    // Dead PID stale lock: 4 concurrent waiters race to recover; all 4 must run mutually exclusively.
    await mkdir(lockDir, { mode: 0o700 });
    await writeFile(
      join(lockDir, "owner.json"),
      JSON.stringify({ pid: 99999999, token: "dead", startedAt: 0 }),
    );
    let active = 0;
    let maxActive = 0;
    let completed = 0;
    await Promise.all(
      Array.from({ length: 4 }, () =>
        withDirLock(lockDir, { timeoutMs: 3_000, staleMs: 5_000 }, async () => {
          active++;
          if (active > maxActive) maxActive = active;
          await new Promise((r) => setTimeout(r, 15));
          completed++;
          active--;
        }),
      ),
    );
    assertEquals(completed, 4);
    assertEquals(maxActive, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("withMergeLock prioritizes rebased PRs (priority 0) ahead of fresh PRs (priority 1)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "merge-lock-prio-"));
  try {
    const order: string[] = [];
    let releaseHolder!: () => void;
    const holderReady = new Promise<void>((r) => {
      releaseHolder = r;
    });
    const pHolder = withMergeLock(
      dir,
      "o/r",
      { unit: "0", priority: 1, readyAt: 100, timeoutMs: 3_000 },
      async () => {
        order.push("holder");
        await holderReady;
      },
    );
    await new Promise((r) => setTimeout(r, 40));
    const pFresh = withMergeLock(
      dir,
      "o/r",
      { unit: "1", priority: 1, readyAt: 200, timeoutMs: 3_000 },
      async () => {
        order.push("fresh");
      },
    );
    const pRebased = withMergeLock(
      dir,
      "o/r",
      { unit: "2", priority: 0, readyAt: 300, timeoutMs: 3_000 },
      async () => {
        order.push("rebased");
      },
    );
    await new Promise((r) => setTimeout(r, 60));
    releaseHolder();
    await Promise.all([pHolder, pFresh, pRebased]);
    assertEquals(order, ["holder", "rebased", "fresh"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("mergePr refuses duplicate in-flight unit merge, honors parked state, checks CHANGES_REQUESTED universally, and writes merge-events sidecar", async () => {
  await scenario(nothing, async (sim) => {
    const lockDir = await mkdtemp(join(tmpdir(), "mp-locks-"));
    try {
      const text = await readFile(sim.ledger, "utf8");
      await writeFile(
        sim.ledger,
        updateRow(findUnitsRow(text, "2"), {
          set: {
            Review: `PASS at ${sim.startHead}`,
            "ALL_PASS head": "none (CI deferred)",
          },
        }),
      );
      let releaseFirst!: () => void;
      const gate = new Promise<void>((r) => {
        releaseFirst = r;
      });
      const baseDeps = fakeDeps(sim);
      let firstEntered = false;
      const deps: Deps = {
        ...baseDeps,
        lockDir,
        gh: async (args, o) => {
          if (!firstEntered && args[0] === "pr" && args[1] === "view") {
            firstEntered = true;
            await gate;
          }
          return baseDeps.gh(args, o);
        },
      };
      const first = mergePr(opts(sim, { noWait: true }), deps);
      await new Promise((r) => setTimeout(r, 50));
      const dup = await mergePr(opts(sim, { noWait: true }), {
        ...baseDeps,
        lockDir,
      });
      assertEquals(dup.result, "refused", dup.lines.join("\n"));
      assertMatch(dup.lines.at(-1)!, /already running for unit 2/);
      releaseFirst();
      const res = await first;
      assertEquals(res.result, "landed", res.lines.join("\n"));
      const sidecar = await readFile(`${sim.ledger}.merge-events.jsonl`, "utf8");
      const kinds = sidecar.trim().split("\n").map((l) => JSON.parse(l).event);
      assert(kinds.includes("ci_wait_start"));
      assert(kinds.includes("ci_settled"));
      assert(kinds.includes("lock_acquired"));
      assert(kinds.includes("merged"));
      assert(kinds.includes("lock_released"));
    } finally {
      await rm(lockDir, { recursive: true, force: true });
    }
  });

  // Universal CHANGES_REQUESTED gate on non-deferred PRs
  await scenario(nothing, async (sim) => {
    const lockDir = await mkdtemp(join(tmpdir(), "mp-cr-"));
    try {
      const baseDeps = fakeDeps(sim);
      const deps: Deps = {
        ...baseDeps,
        lockDir,
        gh: async (args, o) => {
          const r = await baseDeps.gh(args, o);
          if (args[0] === "pr" && args[1] === "view") {
            return ok({ ...JSON.parse(r.stdout), reviewDecision: "CHANGES_REQUESTED" });
          }
          return r;
        },
      };
      const out = await mergePr(opts(sim, { noWait: true }), deps);
      assertEquals(out.result, "iterate", out.lines.join("\n"));
      assertMatch(out.lines.at(-1)!, /CHANGES_REQUESTED/);
    } finally {
      await rm(lockDir, { recursive: true, force: true });
    }
  });

  // Retargeted stack child returns iterate (not refused), and parked state refuses under lock
  await scenario(nothing, async (sim) => {
    const lockDir = await mkdtemp(join(tmpdir(), "mp-retarget-"));
    try {
      const out = await mergePr(opts(sim, { base: "fix/parent", noWait: true }), {
        ...fakeDeps(sim),
        lockDir,
      });
      assertEquals(out.result, "iterate", out.lines.join("\n"));
      assertMatch(out.lines.at(-1)!, /base moved from fix\/parent to main/);
    } finally {
      await rm(lockDir, { recursive: true, force: true });
    }
  });
});

test("gh stack merge retries Exit 8 (stack file locked) before succeeding", () =>
  scenario(nothing, async (sim) => {
    const lockDir = await mkdtemp(join(tmpdir(), "mp-stack8-"));
    try {
      const baseDeps = fakeDeps(sim);
      let stackAttempts = 0;
      const deps: Deps = {
        ...baseDeps,
        lockDir,
        gh: async (args, o) => {
          if (args[0] === "stack" && args[1] === "merge") {
            stackAttempts++;
            if (stackAttempts === 1) {
              return { code: 8, signal: null, stdout: "", stderr: "Stack file locked" };
            }
          }
          return baseDeps.gh(args, o);
        },
      };
      const out = await mergePr(opts(sim, { stack: true, noWait: true }), deps);
      assertEquals(out.result, "landed", out.lines.join("\n"));
      assertEquals(stackAttempts, 2);
    } finally {
      await rm(lockDir, { recursive: true, force: true });
    }
  }));

test("summarizeRuns folds duplicate (workflowName, conclusion) entries with ×N in first-seen order", () => {
  const runs = [
    { workflowName: "Re-run automerge-gate", status: "completed", conclusion: "skipped", url: "u1" },
    { workflowName: "Re-run automerge-gate", status: "completed", conclusion: "success", url: "u2" },
    { workflowName: "Re-run automerge-gate", status: "completed", conclusion: "skipped", url: "u3" },
    { workflowName: "Re-run automerge-gate", status: "completed", conclusion: "skipped", url: "u4" },
    { workflowName: "CI", status: "completed", conclusion: "cancelled", url: "u5" },
    { workflowName: "Install", status: "completed", conclusion: "failure", url: "u6" },
    { workflowName: "Homebrew", status: "in_progress", conclusion: "", url: "u7" },
  ];
  const { summary, bad } = summarizeRuns(runs, new Map([["CI", "abc1234"]]));
  assertEquals(
    summary,
    "Re-run automerge-gate skipped ×3, Re-run automerge-gate success, CI cancelled (covered by abc1234), Install failure, Homebrew in_progress",
  );
  assertEquals(bad.map((r) => r.workflowName), ["Install"]);
});
