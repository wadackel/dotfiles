// The pull requests each pane works on: what `agentower --fetch-prs` asks
// GitHub for, the cache it leaves under ~/.cache/agentower, and how a row picks
// its PR out of that cache. The fetch runs in a detached process of its own,
// because a popup that closes within the 1-2.5 s a `gh api graphql` call takes
// would otherwise throw the answer away; every Agentower process only reads
// the cache, once per tick.

// --- Repository facts read from the git dir ---

// `owner/name` of a github.com remote URL in any of the forms git accepts for
// it; null for every other host, GitHub Enterprise included.
export function parseGithubRemote(url: string): string | null {
  const m =
    /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/(?:[^@/]+@)?github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/
      .exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

// The github.com remotes in the text of a checkout's common dir `config`, in
// file order. Read as a file rather than through `git config` because it sits
// on the tick, and git would read the repository's config anyway.
function githubRemotesFromConfig(
  configText: string,
): { remote: string; slug: string }[] {
  let section = "";
  const urls: { remote: string; slug: string }[] = [];
  for (const raw of configText.split("\n")) {
    const line = raw.trim();
    const header = /^\[\s*remote\s+"([^"]+)"\s*\]$/.exec(line);
    if (header) {
      section = header[1];
      continue;
    }
    if (line.startsWith("[")) {
      section = "";
      continue;
    }
    if (!section) continue;
    const kv = /^url\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    const slug = parseGithubRemote(kv[1]);
    if (slug) urls.push({ remote: section, slug });
  }
  return urls;
}

// The github.com repository a checkout pushes to: `origin` when that is on
// github.com, otherwise the first github.com remote.
export function githubSlugFromConfig(configText: string): string {
  const urls = githubRemotesFromConfig(configText);
  return (urls.find((u) => u.remote === "origin") ?? urls[0])?.slug ?? "";
}

// The repository a bare `#123` in a checkout refers to: `upstream` before
// `origin`, because a PR opened from a fork is numbered in the upstream. The
// same rule as the `ghref:` handler in wezterm.lua, so a `#123` opens the same
// page whether Agentower linked it or WezTerm resolved it.
export function issueSlugFromConfig(configText: string): string {
  const urls = githubRemotesFromConfig(configText);
  return (urls.find((u) => u.remote === "upstream") ??
    urls.find((u) => u.remote === "origin"))?.slug ?? "";
}

// `refs/remotes/origin/HEAD` names the default branch once a clone or
// `git remote set-head` wrote it; "" when it does not.
export function defaultBranchFromOriginHead(text: string): string {
  const m = /^ref:\s+refs\/remotes\/origin\/(.+)$/.exec(text.trim());
  return m ? m[1] : "";
}

// --- Cache ---

export type PrCi = "failure" | "pending" | "success" | "none";

export interface PrInfo {
  repo: string;
  number: number;
  state: "OPEN" | "MERGED" | "CLOSED";
  draft: boolean;
  mergedAtSec: number | null;
  author: string;
  crossRepo: boolean;
  ci: PrCi;
  // Checks that passed (skipped and neutral included, as the PR page counts
  // them) out of all checks on the head commit.
  passed: number;
  total: number;
  changesRequested: boolean;
  conflict: boolean;
}

export interface PrCache {
  version: 1;
  // When the last fetch succeeded, and when one last ran at all.
  fetchedAtSec: number | null;
  attemptedAtSec: number | null;
  prs: Record<string, PrInfo>;
  // `owner/name:branch` → PRs whose head is that branch of that repository.
  branches: Record<string, string[]>;
  // `<agent>/<sessionId>` → the user's own PRs the session's transcript links.
  sessions: Record<string, string[]>;
}

export const PR_FETCH_INTERVAL_SEC = 60;
// Three missed fetches. A popup opened after an hour shows the old result as
// stale for the second or two its own fetch takes, which is what it is.
export const PR_STALE_SEC = 180;

export function emptyPrCache(): PrCache {
  return {
    version: 1,
    fetchedAtSec: null,
    attemptedAtSec: null,
    prs: {},
    branches: {},
    sessions: {},
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isTime = (v: unknown): boolean =>
  v === null || (typeof v === "number" && Number.isFinite(v));

const isKeyLists = (v: unknown): boolean =>
  isRecord(v) &&
  Object.values(v).every((keys) =>
    Array.isArray(keys) && keys.every((k) => typeof k === "string")
  );

const isPrInfo = (v: unknown): boolean =>
  isRecord(v) && typeof v.repo === "string" && typeof v.number === "number" &&
  (v.state === "OPEN" || v.state === "MERGED" || v.state === "CLOSED") &&
  typeof v.ci === "string" && isTime(v.mergedAtSec) &&
  typeof v.author === "string" && typeof v.passed === "number" &&
  typeof v.total === "number";

// Every reader dereferences the cache on each tick, so a file of the right
// version and the wrong shape is refused like one that does not parse.
export function parsePrCache(text: string): PrCache | null {
  try {
    const v = JSON.parse(text);
    if (
      !isRecord(v) || v.version !== 1 || !isTime(v.fetchedAtSec) ||
      !isTime(v.attemptedAtSec) || !isRecord(v.prs) ||
      !Object.values(v.prs).every(isPrInfo) || !isKeyLists(v.branches) ||
      !isKeyLists(v.sessions)
    ) return null;
    return v as unknown as PrCache;
  } catch {
    return null;
  }
}

export function prKey(repo: string, number: number): string {
  return `${repo}#${number}`;
}

// A time ahead of the clock was written before the clock was set back. Taken
// as it is, its distance to now stays negative, and neither the fetch nor the
// stale mark would come until the clock caught up.
const pastOrNull = (sec: number | null, nowSec: number): number | null =>
  sec !== null && sec <= nowSec ? sec : null;

export function prCacheStale(cache: PrCache, nowSec: number): boolean {
  const fetched = pastOrNull(cache.fetchedAtSec, nowSec);
  return fetched === null || nowSec - fetched > PR_STALE_SEC;
}

// Whether a reader should start a fetch: nothing ran in the last interval,
// whether it succeeded or not, so a failing `gh` is retried once a minute
// rather than once a tick.
export function prFetchDue(cache: PrCache | null, nowSec: number): boolean {
  if (!cache) return true;
  const last = Math.max(
    pastOrNull(cache.fetchedAtSec, nowSec) ?? 0,
    pastOrNull(cache.attemptedAtSec, nowSec) ?? 0,
  );
  return nowSec - last >= PR_FETCH_INTERVAL_SEC;
}

// --- What a row shows ---

export type PrProblem = "ci failed" | "changes requested" | "conflict" | "";

export function prProblem(pr: PrInfo): PrProblem {
  if (pr.ci === "failure") return "ci failed";
  if (pr.changesRequested) return "changes requested";
  if (pr.conflict) return "conflict";
  return "";
}

// 3 needs the user, 2 is still moving, 1 is fine.
export function prUrgency(pr: PrInfo): number {
  if (prProblem(pr)) return 3;
  return pr.ci === "pending" ? 2 : 1;
}

export interface RowPr {
  primary: PrInfo;
  // Other open PRs of the same pane.
  others: number;
}

export interface RowPrSource {
  agent: string;
  sessionId: string;
  repoSlug?: string;
  worktreeBranch: string;
  startedAtSec: number | null;
}

// The branch's open PRs when there are any, the transcript's otherwise; the
// most urgent of them first. With none open, a PR merged since the prompt that
// is running now (a session that merged its own PR) until the next prompt.
export function resolveRowPr(
  row: RowPrSource,
  cache: PrCache | null,
): RowPr | null {
  if (!cache) return null;
  const pick = (keys: string[] | undefined): PrInfo[] =>
    (keys ?? []).flatMap((k) => cache.prs[k] ? [cache.prs[k]] : []);
  const fromBranch = row.repoSlug && row.worktreeBranch
    ? pick(cache.branches[`${row.repoSlug}:${row.worktreeBranch}`])
    : [];
  const fromSession = row.sessionId
    ? pick(cache.sessions[`${row.agent}/${row.sessionId}`])
    : [];
  const open = (s: PrInfo[]) => s.filter((p) => p.state === "OPEN");
  const branchOpen = open(fromBranch);
  const opened = branchOpen.length > 0 ? branchOpen : open(fromSession);
  if (opened.length > 0) {
    const sorted = [...opened].sort((a, b) =>
      prUrgency(b) - prUrgency(a) || b.number - a.number
    );
    return { primary: sorted[0], others: sorted.length - 1 };
  }
  const since = row.startedAtSec;
  if (since === null) return null;
  const merged = [...fromBranch, ...fromSession].filter((p) =>
    p.state === "MERGED" && p.mergedAtSec !== null && p.mergedAtSec >= since
  ).sort((a, b) => (b.mergedAtSec ?? 0) - (a.mergedAtSec ?? 0));
  return merged.length > 0 ? { primary: merged[0], others: 0 } : null;
}

// An agent that has finished its turn while its PR has a problem waits for the
// user like any other waiting pane. A pane already waiting on something else
// (a permission, a question) keeps that reason, and a running one is left
// alone: autopilot and /ship fix their own CI.
export function withPrAttention<
  T extends { status: string; waitReason: string; pr?: RowPr | null },
>(row: T): T {
  const pr = row.pr?.primary;
  if (!pr || pr.state !== "OPEN") return row;
  const problem = prProblem(pr);
  if (!problem) return row;
  const finished = row.status === "idle" ||
    (row.status === "waiting" && row.waitReason === "idle prompt");
  return finished ? { ...row, status: "waiting", waitReason: problem } : row;
}

// --- The query ---

export interface FetchTargets {
  branches: { repo: string; branch: string }[];
  numbers: { repo: string; number: number }[];
}

const PR_FIELDS = `number state isDraft mergedAt isCrossRepository mergeable
reviewDecision author { login }
commits(last: 1) { nodes { commit { statusCheckRollup { state contexts {
checkRunCount checkRunCountsByState { state count }
statusContextCount statusContextCountsByState { state count } } } } } }`;

// One `gh api graphql` call for every target, aliased per repository. Every
// value goes in as a variable, never into the query text, so a branch name or
// a repository read from a transcript cannot change the query.
export function buildPrQuery(
  targets: FetchTargets,
): { query: string; args: string[] } {
  const repos = [
    ...new Set([
      ...targets.branches.map((t) => t.repo),
      ...targets.numbers.map((t) => t.repo),
    ]),
  ];
  const decls: string[] = [];
  const args: string[] = [];
  const blocks = repos.map((repo, i) => {
    const [owner, name] = repo.split("/");
    decls.push(`$o${i}: String!`, `$n${i}: String!`);
    args.push("-f", `o${i}=${owner}`, "-f", `n${i}=${name}`);
    const fields: string[] = [];
    targets.branches.filter((t) => t.repo === repo).forEach((t, j) => {
      decls.push(`$b${i}_${j}: String!`);
      args.push("-f", `b${i}_${j}=${t.branch}`);
      fields.push(
        `b${j}: pullRequests(headRefName: $b${i}_${j}, first: 5, states: [OPEN, MERGED], orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { ...F } }`,
      );
    });
    targets.numbers.filter((t) => t.repo === repo).forEach((t, k) => {
      decls.push(`$p${i}_${k}: Int!`);
      args.push("-F", `p${i}_${k}=${t.number}`);
      fields.push(`p${k}: pullRequest(number: $p${i}_${k}) { ...F }`);
    });
    return `r${i}: repository(owner: $o${i}, name: $n${i}) { ${
      fields.join(" ")
    } }`;
  });
  const query = `query(${decls.join(", ")}) { viewer { login } ${
    blocks.join(" ")
  } }\nfragment F on PullRequest { ${PR_FIELDS} }`;
  return { query, args };
}

type Counts = { state: string; count: number }[] | undefined;
const countOf = (counts: Counts, states: string[]): number =>
  (counts ?? []).reduce(
    (n, c) => states.includes(c.state) ? n + c.count : n,
    0,
  );

function parsePrNode(repo: string, node: any): PrInfo | null {
  if (!node || typeof node.number !== "number") return null;
  const rollup = node.commits?.nodes?.[0]?.commit?.statusCheckRollup;
  const ctx = rollup?.contexts;
  const total = (ctx?.checkRunCount ?? 0) + (ctx?.statusContextCount ?? 0);
  const passed =
    countOf(ctx?.checkRunCountsByState, ["SUCCESS", "NEUTRAL", "SKIPPED"]) +
    countOf(ctx?.statusContextCountsByState, ["SUCCESS"]);
  const state = rollup?.state as string | undefined;
  const ci: PrCi = !state
    ? "none"
    : state === "FAILURE" || state === "ERROR"
    ? "failure"
    : state === "PENDING" || state === "EXPECTED"
    ? "pending"
    : "success";
  const merged = node.mergedAt ? Date.parse(node.mergedAt) : NaN;
  return {
    repo,
    number: node.number,
    state: node.state === "MERGED" || node.state === "CLOSED"
      ? node.state
      : "OPEN",
    draft: node.isDraft === true,
    mergedAtSec: Number.isFinite(merged) ? Math.floor(merged / 1000) : null,
    author: node.author?.login ?? "",
    crossRepo: node.isCrossRepository === true,
    ci,
    passed,
    total,
    changesRequested: node.reviewDecision === "CHANGES_REQUESTED",
    conflict: node.mergeable === "CONFLICTING",
  };
}

// Whether one of the two paths lies inside the other. An error without a path
// has the empty one, which lies inside every part of the answer.
const overlaps = (a: string[], b: string[]): boolean =>
  a.slice(0, Math.min(a.length, b.length)).every((seg, i) => seg === b[i]);

export interface ResponseContext {
  targets: FetchTargets;
  sessionLinks: Record<string, string[]>;
  nowSec: number;
  // The cache the answer replaces, for the parts the answer could not read.
  prev: PrCache | null;
}

// Fills the cache from the answer to buildPrQuery. A PR the transcript links
// is kept only when the viewer wrote it, since a session also links PRs it
// merely looked at; a branch's PR from a fork is dropped, since a fork's
// `main` shares the name of every repository's default branch. A closed PR is
// dropped everywhere. Returns null when the answer carries no data, or no
// viewer to tell the user's own PRs by.
//
// gh exits non-zero with the rest of the answer on stdout when a repository or
// a PR cannot be read. A part that is null, or that an error's path points
// into, is unknown rather than empty: it keeps what `prev` held for it, and
// when that was a PR, `fetchedAtSec` stays `prev`'s, so the row goes stale
// instead of losing its PR or passing for fresh.
export function prCacheFromResponse(
  response: any,
  { targets, sessionLinks, nowSec, prev }: ResponseContext,
): PrCache | null {
  const data = response?.data;
  if (!data || typeof data !== "object") return null;
  const viewer: string = data.viewer?.login ?? "";
  if (!viewer) return null;
  const errorPaths: string[][] = Array.isArray(response.errors)
    ? response.errors.map((e: any) =>
      Array.isArray(e?.path) ? e.path.map(String) : []
    )
    : [];
  const unknown = (path: string[]) => errorPaths.some((p) => overlaps(p, path));
  const cache = emptyPrCache();
  cache.attemptedAtSec = nowSec;
  const repos = [
    ...new Set([
      ...targets.branches.map((t) => t.repo),
      ...targets.numbers.map((t) => t.repo),
    ]),
  ];
  const unreadBranches: string[] = [];
  const unreadPrs: string[] = [];
  // Every PR this answer did read, the ones it then dropped included.
  const read = new Map<string, PrInfo>();
  repos.forEach((repo, i) => {
    const r = data[`r${i}`];
    targets.branches.filter((t) => t.repo === repo).forEach((t, j) => {
      const branchKey = `${repo}:${t.branch}`;
      const nodes = r?.[`b${j}`]?.nodes;
      if (!Array.isArray(nodes) || unknown([`r${i}`, `b${j}`])) {
        unreadBranches.push(branchKey);
        return;
      }
      const keys: string[] = [];
      for (const node of nodes) {
        const pr = parsePrNode(repo, node);
        if (!pr) continue;
        read.set(prKey(repo, pr.number), pr);
        if (pr.crossRepo || pr.state === "CLOSED") continue;
        cache.prs[prKey(repo, pr.number)] = pr;
        keys.push(prKey(repo, pr.number));
      }
      cache.branches[branchKey] = keys;
    });
    targets.numbers.filter((t) => t.repo === repo).forEach((t, k) => {
      const node = r?.[`p${k}`];
      if (!node || unknown([`r${i}`, `p${k}`])) {
        unreadPrs.push(prKey(repo, t.number));
        return;
      }
      const pr = parsePrNode(repo, node);
      if (!pr) return;
      read.set(prKey(repo, pr.number), pr);
      if (pr.state === "CLOSED" || pr.author !== viewer) return;
      cache.prs[prKey(repo, pr.number)] = pr;
    });
  });
  // A PR another part did read is kept as that part found it, or dropped when
  // that showed it closed; only a PR nothing read falls back to `prev`.
  let carried = false;
  const carryForBranch = (key: string): boolean => {
    const fresh = read.get(key);
    if (fresh) {
      if (fresh.crossRepo || fresh.state === "CLOSED") return false;
      cache.prs[key] = fresh;
      return true;
    }
    const pr = prev?.prs[key];
    if (!pr) return false;
    cache.prs[key] = pr;
    carried = true;
    return true;
  };
  for (const branchKey of unreadBranches) {
    const keys = prev?.branches[branchKey];
    if (keys) cache.branches[branchKey] = keys.filter(carryForBranch);
  }
  // Only the viewer's own: another author's PR reaches no row through a
  // transcript, and keeping it would only hold the fetch time back.
  for (const key of unreadPrs) {
    const pr = prev?.prs[key];
    if (read.has(key) || cache.prs[key] || pr?.author !== viewer) continue;
    cache.prs[key] = pr;
    carried = true;
  }
  cache.fetchedAtSec = carried ? prev?.fetchedAtSec ?? null : nowSec;
  for (const [session, links] of Object.entries(sessionLinks)) {
    const keys = links.filter((k) => {
      const pr = cache.prs[k];
      return pr !== undefined && pr.author === viewer;
    });
    if (keys.length > 0) cache.sessions[session] = keys;
  }
  return cache;
}

// --- Transcript links ---

// `owner/name#number` of a Claude transcript line that records a PR link.
// Only lines that name `pr-link` are parsed, since a transcript can reach
// 100 MB and nearly all of it is messages.
export function prLinkFromLine(line: string): string | null {
  if (!line.includes('"pr-link"')) return null;
  try {
    const v = JSON.parse(line);
    if (v?.type !== "pr-link") return null;
    const repo = v.prRepository;
    const number = v.prNumber;
    if (
      typeof repo !== "string" ||
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)
    ) return null;
    if (!Number.isInteger(number) || number <= 0) return null;
    return prKey(repo, number);
  } catch {
    return null;
  }
}

export interface LinkState {
  version: 1;
  // Per Claude session: its transcript, how far it was read (bytes, always at
  // a line boundary), and the PRs found so far.
  sessions: Record<string, { path: string; offset: number; links: string[] }>;
}

export function parseLinkState(text: string): LinkState {
  try {
    const v = JSON.parse(text);
    if (v?.version === 1 && typeof v.sessions === "object") return v;
  } catch {
    // a missing or torn file starts over
  }
  return { version: 1, sessions: {} };
}

// The links in a chunk read from `offset`, and where the next read starts:
// after the last newline, so a line still being written is read whole later.
export function scanLinks(
  chunk: Buffer,
): { links: string[]; consumed: number } {
  const end = chunk.lastIndexOf(0x0a);
  if (end < 0) return { links: [], consumed: 0 };
  const links: string[] = [];
  for (const line of chunk.subarray(0, end).toString("utf8").split("\n")) {
    const link = prLinkFromLine(line);
    if (link && !links.includes(link)) links.push(link);
  }
  return { links, consumed: end + 1 };
}
