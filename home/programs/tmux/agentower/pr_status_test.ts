import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import {
  buildPrQuery,
  defaultBranchFromOriginHead,
  emptyPrCache,
  githubSlugFromConfig,
  issueSlugFromConfig,
  parseGithubRemote,
  parsePrCache,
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

test("issueSlugFromConfig: upstream before origin, and nothing else", () => {
  const remote = (name: string, url: string) =>
    `[remote "${name}"]\n\turl = ${url}\n`;
  assertEquals(
    issueSlugFromConfig(
      remote("origin", "git@github.com:me/fork.git") +
        remote("upstream", "https://github.com/up/stream.git"),
    ),
    "up/stream",
  );
  assertEquals(
    issueSlugFromConfig(
      remote("upstream", "https://gitlab.com/up/stream.git") +
        remote("origin", "git@github.com:me/fork.git"),
    ),
    "me/fork",
  );
  assertEquals(
    issueSlugFromConfig(remote("gh", "https://github.com/x/y.git")),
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
    {
      targets,
      sessionLinks: { "claude/s1": ["o/r#8", "o/r#9"] },
      nowSec: 2000,
      prev: null,
    },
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

test("prCacheFromResponse: an answer without data or without a viewer is no result", () => {
  const ctx = {
    targets: { branches: [], numbers: [] },
    sessionLinks: {},
    nowSec: 1,
    prev: null,
  };
  assertEquals(prCacheFromResponse({ errors: [{}] }, ctx), null);
  assertEquals(prCacheFromResponse({ data: { viewer: null } }, ctx), null);
});

test("prCacheFromResponse: a part the answer could not read keeps the previous PRs and the old fetch time", () => {
  const prev = mkCache([mkPr({ number: 7, ci: "failure" })], {
    branches: { "o/r:feat": ["o/r#7"] },
  });
  const targets = { branches: [{ repo: "o/r", branch: "feat" }], numbers: [] };
  // What gh printed, with exit 1, for a repository it could not resolve.
  const cache = prCacheFromResponse(
    {
      data: { viewer: { login: "me" }, r0: null },
      errors: [{ type: "NOT_FOUND", path: ["r0"] }],
    },
    { targets, sessionLinks: {}, nowSec: 2000, prev },
  )!;
  assertEquals(cache.branches, { "o/r:feat": ["o/r#7"] });
  assertEquals(cache.prs["o/r#7"].ci, "failure");
  assertEquals([cache.fetchedAtSec, cache.attemptedAtSec], [1000, 2000]);
});

test("prCacheFromResponse: an error inside one part leaves the parts it does not touch fresh", () => {
  const prev = mkCache([
    mkPr({ number: 7, ci: "failure" }),
    mkPr({ repo: "o/s", number: 8, ci: "failure" }),
  ], { branches: { "o/r:feat": ["o/r#7"], "o/s:x": ["o/s#8"] } });
  const targets = {
    branches: [{ repo: "o/r", branch: "feat" }, { repo: "o/s", branch: "x" }],
    numbers: [],
  };
  const cache = prCacheFromResponse(
    {
      data: {
        viewer: { login: "me" },
        r0: { b0: { nodes: [node({ number: 7 })] } },
        r1: { b0: { nodes: [node({ number: 8 })] } },
      },
      // A field deep in o/s's PR failed; its node is there but cannot be trusted.
      errors: [{ path: ["r1", "b0", "nodes", 0, "commits"] }],
    },
    { targets, sessionLinks: {}, nowSec: 2000, prev },
  )!;
  assertEquals(cache.branches, { "o/r:feat": ["o/r#7"], "o/s:x": ["o/s#8"] });
  assertEquals(cache.prs["o/r#7"].passed, 3);
  assertEquals(cache.prs["o/s#8"], prev.prs["o/s#8"]);
  assertEquals(cache.fetchedAtSec, 1000);
});

test("prCacheFromResponse: an unread part with nothing to keep leaves the fetch fresh", () => {
  const targets = {
    branches: [{ repo: "o/r", branch: "feat" }],
    numbers: [{ repo: "o/r", number: 9 }],
  };
  const cache = prCacheFromResponse(
    {
      data: {
        viewer: { login: "me" },
        r0: { b0: { nodes: [node({ number: 7 })] }, p0: null },
      },
      errors: [{ type: "NOT_FOUND", path: ["r0", "p0"] }],
    },
    {
      targets,
      sessionLinks: { "claude/s1": ["o/r#9"] },
      nowSec: 2000,
      prev: mkCache([], {}),
    },
  )!;
  assertEquals(cache.branches, { "o/r:feat": ["o/r#7"] });
  assertEquals(cache.prs["o/r#9"], undefined);
  assertEquals(cache.sessions, {});
  assertEquals(cache.fetchedAtSec, 2000);
});

test("prCacheFromResponse: a PR one part read is not put back to its older state by an unread part", () => {
  const prev = mkCache([mkPr({ number: 7, ci: "failure" })], {
    branches: { "o/r:feat": ["o/r#7"] },
  });
  const targets = {
    branches: [{ repo: "o/r", branch: "feat" }],
    numbers: [{ repo: "o/r", number: 7 }],
  };
  const success = node({
    number: 7,
    commits: {
      nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }],
    },
  });
  const cache = prCacheFromResponse(
    {
      data: { viewer: { login: "me" }, r0: { b0: { nodes: [success] } } },
      errors: [{ path: ["r0", "p0"] }],
    },
    { targets, sessionLinks: {}, nowSec: 2000, prev },
  )!;
  assertEquals(cache.prs["o/r#7"].ci, "success");
  assertEquals(cache.fetchedAtSec, 2000);
});

test("prCacheFromResponse: a PR another part read as closed is dropped, not kept from before", () => {
  const prev = mkCache([mkPr({ number: 7, ci: "failure" })], {
    branches: { "o/r:feat": ["o/r#7"] },
  });
  const targets = {
    branches: [{ repo: "o/r", branch: "feat" }],
    numbers: [{ repo: "o/r", number: 7 }],
  };
  const cache = prCacheFromResponse(
    {
      data: {
        viewer: { login: "me" },
        r0: { b0: null, p0: node({ number: 7, state: "CLOSED" }) },
      },
      errors: [{ path: ["r0", "b0"] }],
    },
    { targets, sessionLinks: {}, nowSec: 2000, prev },
  )!;
  assertEquals(cache.branches, { "o/r:feat": [] });
  assertEquals(cache.prs["o/r#7"], undefined);
  assertEquals(cache.fetchedAtSec, 2000);
});

test("prCacheFromResponse: an unread transcript PR by someone else is not kept", () => {
  const prev = mkCache([mkPr({ number: 9, author: "someone" })], {});
  const targets = { branches: [], numbers: [{ repo: "o/r", number: 9 }] };
  const cache = prCacheFromResponse(
    {
      data: { viewer: { login: "me" }, r0: { p0: null } },
      errors: [{ path: ["r0", "p0"] }],
    },
    { targets, sessionLinks: {}, nowSec: 2000, prev },
  )!;
  assertEquals(cache.prs, {});
  assertEquals(cache.fetchedAtSec, 2000);
});

test("parsePrCache: a cache of the wrong shape is no cache", () => {
  const good = mkCache([mkPr()], { branches: { "o/r:feat": ["o/r#1"] } });
  good.attemptedAtSec = 1000;
  assertEquals(parsePrCache(JSON.stringify(good)), good);
  const broken: Record<string, unknown>[] = [
    { prs: null },
    { branches: null },
    { sessions: [] },
    { branches: { "o/r:feat": "o/r#1" } },
    { prs: { "o/r#1": null } },
    { prs: { "o/r#1": { ...mkPr(), number: "1" } } },
    { fetchedAtSec: "1000" },
    { attemptedAtSec: undefined },
  ];
  for (const change of broken) {
    assertEquals(
      parsePrCache(JSON.stringify({ ...good, ...change })),
      null,
      JSON.stringify(change),
    );
  }
  assertEquals(parsePrCache("null"), null);
  assertEquals(parsePrCache("{"), null);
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

test("prFetchDue / prCacheStale: times ahead of the clock count as no fetch", () => {
  // Written an hour ahead, before the clock was set back.
  const ahead = {
    ...mkCache([], {}),
    fetchedAtSec: 4600,
    attemptedAtSec: 4600,
  };
  assertEquals(prFetchDue(ahead, 1000), true);
  assertEquals(prCacheStale(ahead, 1000), true);
  // The fetch that then failed moved only attemptedAtSec.
  const retried = { ...ahead, attemptedAtSec: 1000 };
  assertEquals(prFetchDue(retried, 1059), false);
  assertEquals(prFetchDue(retried, 1060), true);
  assertEquals(prCacheStale(retried, 1000), true);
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
