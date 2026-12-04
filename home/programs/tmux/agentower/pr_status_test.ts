import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import {
  buildPrQuery,
  defaultBranchFromOriginHead,
  emptyPrCache,
  githubSlugFromConfig,
  parseGithubRemote,
  type PrCache,
  prCacheFromResponse,
  prCacheStale,
  prFetchDue,
  type PrInfo,
  prKey,
  resolveRowPr,
  type RowPrSource,
  scanLinks,
  withPrAttention,
} from "./pr_status.ts";

function mkPr(overrides: Partial<PrInfo> = {}): PrInfo {
  return {
    repo: "o/r",
    number: 1,
    state: "OPEN",
    draft: false,
    mergedAtSec: null,
    author: "me",
    crossRepo: false,
    ci: "success",
    passed: 3,
    total: 3,
    changesRequested: false,
    conflict: false,
    ...overrides,
  };
}

function mkCache(
  prs: PrInfo[],
  maps: { branches?: PrCache["branches"]; sessions?: PrCache["sessions"] },
): PrCache {
  const cache = emptyPrCache();
  cache.fetchedAtSec = 1000;
  for (const pr of prs) cache.prs[prKey(pr.repo, pr.number)] = pr;
  cache.branches = maps.branches ?? {};
  cache.sessions = maps.sessions ?? {};
  return cache;
}

function mkSource(overrides: Partial<RowPrSource> = {}): RowPrSource {
  return {
    agent: "claude",
    sessionId: "s1",
    repoSlug: "o/r",
    worktreeBranch: "feat",
    startedAtSec: 500,
    ...overrides,
  };
}

// --- remotes ---

test("parseGithubRemote: ssh, scp-like and https forms, with or without .git", () => {
  assertEquals(
    parseGithubRemote("git@github.com:alice/daxial.git"),
    "alice/daxial",
  );
  assertEquals(
    parseGithubRemote("ssh://git@github.com/alice/daxial"),
    "alice/daxial",
  );
  assertEquals(
    parseGithubRemote("https://github.com/alice/dotfiles.git\n"),
    "alice/dotfiles",
  );
  assertEquals(
    parseGithubRemote("https://token@github.com/o/r.nvim"),
    "o/r.nvim",
  );
});

test("parseGithubRemote: other hosts, GitHub Enterprise included, are not github.com", () => {
  assertEquals(parseGithubRemote("git@github.example.com:o/r.git"), null);
  assertEquals(parseGithubRemote("https://gitlab.com/o/r.git"), null);
  assertEquals(parseGithubRemote("/local/path/repo.git"), null);
});

test("githubSlugFromConfig: origin wins, otherwise the first github.com remote", () => {
  const config = `[core]
\tbare = false
[remote "upstream"]
\turl = git@github.com:up/stream.git
[remote "origin"]
\turl = git@github.com:me/fork.git
\tfetch = +refs/heads/*:refs/remotes/origin/*
`;
  assertEquals(githubSlugFromConfig(config), "me/fork");
  assertEquals(
    githubSlugFromConfig(`[remote "origin"]
\turl = https://gitlab.com/x/y.git
[remote "gh"]
\turl = https://github.com/x/y.git
`),
    "x/y",
  );
  assertEquals(
    githubSlugFromConfig(`[core]\n\turl = git@github.com:a/b.git\n`),
    "",
  );
});

test("defaultBranchFromOriginHead: the branch origin/HEAD points at", () => {
  assertEquals(
    defaultBranchFromOriginHead("ref: refs/remotes/origin/main\n"),
    "main",
  );
  assertEquals(defaultBranchFromOriginHead(""), "");
});

// --- the query ---

test("buildPrQuery: every value is a variable, none is in the query text", () => {
  const { query, args } = buildPrQuery({
    branches: [{ repo: "o/r", branch: 'feat/"x"' }],
    numbers: [{ repo: "o/r", number: 12 }, { repo: "a/b", number: 3 }],
  });
  assertEquals(query.includes("feat"), false);
  assertEquals(query.includes("o/r"), false);
  assertEquals(args, [
    "-f",
    "o0=o",
    "-f",
    "n0=r",
    "-f",
    'b0_0=feat/"x"',
    "-F",
    "p0_0=12",
    "-f",
    "o1=a",
    "-f",
    "n1=b",
    "-F",
    "p1_0=3",
  ]);
  assertEquals(query.includes("b0: pullRequests(headRefName: $b0_0"), true);
  assertEquals(query.includes("p0: pullRequest(number: $p1_0)"), true);
});

function node(overrides: Record<string, unknown> = {}) {
  return {
    number: 7,
    state: "OPEN",
    isDraft: false,
    mergedAt: null,
    isCrossRepository: false,
    mergeable: "MERGEABLE",
    reviewDecision: null,
    author: { login: "me" },
    commits: {
      nodes: [{
        commit: {
          statusCheckRollup: {
            state: "FAILURE",
            contexts: {
              checkRunCount: 5,
              checkRunCountsByState: [
                { state: "SUCCESS", count: 2 },
                { state: "SKIPPED", count: 1 },
                { state: "FAILURE", count: 2 },
              ],
              statusContextCount: 0,
              statusContextCountsByState: [],
            },
          },
        },
      }],
    },
    ...overrides,
  };
}

test("prCacheFromResponse: CI counts, the problems, and the viewer's own transcript PRs", () => {
  const targets = {
    branches: [{ repo: "o/r", branch: "feat" }],
    numbers: [{ repo: "o/r", number: 8 }, { repo: "o/r", number: 9 }],
  };
  const cache = prCacheFromResponse(
    {
      data: {
        viewer: { login: "me" },
        r0: {
          b0: {
            nodes: [
              node(),
              node({ number: 70, isCrossRepository: true }),
              node({ number: 71, state: "CLOSED" }),
            ],
          },
          p0: node({
            number: 8,
            reviewDecision: "CHANGES_REQUESTED",
            mergeable: "CONFLICTING",
          }),
          p1: node({ number: 9, author: { login: "someone" } }),
        },
      },
    },
    targets,
    { "claude/s1": ["o/r#8", "o/r#9"] },
    2000,
  )!;
  assertEquals(cache.fetchedAtSec, 2000);
  assertEquals(cache.branches, { "o/r:feat": ["o/r#7"] });
  assertEquals(cache.sessions, { "claude/s1": ["o/r#8"] });
  const seven = cache.prs["o/r#7"];
  assertEquals([seven.ci, seven.passed, seven.total], ["failure", 3, 5]);
  assertEquals(cache.prs["o/r#8"].changesRequested, true);
  assertEquals(cache.prs["o/r#8"].conflict, true);
  assertEquals(cache.prs["o/r#9"], undefined);
});

test("prCacheFromResponse: an answer without data is no result", () => {
  assertEquals(
    prCacheFromResponse({ errors: [{}] }, { branches: [], numbers: [] }, {}, 1),
    null,
  );
});

test("prFetchDue / prCacheStale: a minute between fetches, three before stale", () => {
  const cache = mkCache([], {});
  assertEquals(prFetchDue(null, 0), true);
  assertEquals(prFetchDue(cache, 1059), false);
  assertEquals(prFetchDue(cache, 1060), true);
  assertEquals(prFetchDue({ ...cache, attemptedAtSec: 1050 }, 1100), false);
  assertEquals(prCacheStale(cache, 1180), false);
  assertEquals(prCacheStale(cache, 1181), true);
});

// --- which PR a row shows ---

test("resolveRowPr: the branch's open PR comes before the transcript's", () => {
  const cache = mkCache(
    [mkPr({ number: 1 }), mkPr({ number: 2, ci: "failure" })],
    {
      branches: { "o/r:feat": ["o/r#1"] },
      sessions: { "claude/s1": ["o/r#2"] },
    },
  );
  assertEquals(resolveRowPr(mkSource(), cache)?.primary.number, 1);
  assertEquals(
    resolveRowPr(mkSource({ worktreeBranch: "main" }), cache)?.primary.number,
    2,
  );
});

test("resolveRowPr: the most urgent open PR leads and the rest are counted", () => {
  const cache = mkCache(
    [
      mkPr({ number: 1 }),
      mkPr({ number: 2, ci: "pending" }),
      mkPr({ number: 3, changesRequested: true }),
      mkPr({ number: 4, state: "MERGED", mergedAtSec: 900 }),
    ],
    { sessions: { "claude/s1": ["o/r#1", "o/r#2", "o/r#3", "o/r#4"] } },
  );
  const pr = resolveRowPr(mkSource({ repoSlug: "" }), cache);
  assertEquals([pr?.primary.number, pr?.others], [3, 2]);
});

test("resolveRowPr: a merged PR stays until the next prompt", () => {
  const cache = mkCache(
    [mkPr({ number: 5, state: "MERGED", mergedAtSec: 800 })],
    { sessions: { "claude/s1": ["o/r#5"] } },
  );
  assertEquals(
    resolveRowPr(mkSource({ startedAtSec: 500 }), cache)?.primary.number,
    5,
  );
  assertEquals(resolveRowPr(mkSource({ startedAtSec: 801 }), cache), null);
  assertEquals(resolveRowPr(mkSource({ startedAtSec: null }), cache), null);
});

test("resolveRowPr: nothing without a cache or a matching key", () => {
  assertEquals(resolveRowPr(mkSource(), null), null);
  assertEquals(
    resolveRowPr(
      mkSource({ agent: "codex" }),
      mkCache([mkPr()], { sessions: { "claude/s1": ["o/r#1"] } }),
    ),
    null,
  );
});

// --- attention ---

function mkRow(status: string, waitReason: string, pr: PrInfo | null) {
  return { status, waitReason, pr: pr ? { primary: pr, others: 0 } : null };
}

test("withPrAttention: a finished agent with a PR in trouble waits on it", () => {
  const failing = mkPr({ ci: "failure" });
  assertEquals(
    withPrAttention(mkRow("idle", "", failing)).waitReason,
    "ci failed",
  );
  assertEquals(
    withPrAttention(mkRow("waiting", "idle prompt", mkPr({ conflict: true }))),
    mkRow("waiting", "conflict", mkPr({ conflict: true })),
  );
  assertEquals(
    withPrAttention(
      mkRow("idle", "", mkPr({ draft: true, changesRequested: true })),
    ).status,
    "waiting",
  );
});

test("withPrAttention: running, already waiting, merged or healthy panes are left as they are", () => {
  const failing = mkPr({ ci: "failure" });
  for (
    const row of [
      mkRow("running", "", failing),
      mkRow("waiting", "permission", failing),
      mkRow("idle", "", mkPr({ state: "MERGED", ci: "failure" })),
      mkRow("idle", "", mkPr({ ci: "pending" })),
      mkRow("idle", "", null),
    ]
  ) {
    assertEquals(withPrAttention(row), row);
  }
});

// --- transcript links ---

test("scanLinks: pr-link lines up to the last newline, each PR once", () => {
  const link = (n: number, repo = "o/r") =>
    JSON.stringify({ type: "pr-link", prNumber: n, prRepository: repo });
  const text = [
    link(1),
    JSON.stringify({ type: "user", message: "pr-link" }),
    link(1),
    link(2, "bad repo"),
    link(3),
    link(4).slice(0, 20),
  ].join("\n");
  const buf = Buffer.from(text);
  const { links, consumed } = scanLinks(buf);
  assertEquals(links, ["o/r#1", "o/r#3"]);
  assertEquals(buf.subarray(consumed).toString(), link(4).slice(0, 20));
  assertEquals(scanLinks(Buffer.from("no newline")), {
    links: [],
    consumed: 0,
  });
});
