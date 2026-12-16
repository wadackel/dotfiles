import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import {
  basename,
  branchFromHead,
  elapsedSource,
  fitLocation,
  formatElapsed,
  formatRemaining,
  formatRemainingRounded,
  freeCommandLabel,
  locationParts,
  paneDir,
  parseGitLocation,
  parseSubagents,
  renderSubagentTree,
  repoLabel,
  statusColor,
  statusIcon,
  statusShort,
  summaryOf,
  toolSegmentText,
} from "./format_helpers.ts";
import type { PaneRow } from "./pane_row.ts";
import { stringCells } from "./cell_width.ts";

function mkRow(overrides: Partial<PaneRow> = {}): PaneRow {
  return {
    paneId: "%1",
    target: "0:0.0",
    currentCommand: "",
    currentPath: "",
    agent: "",
    status: "",
    startedAtSec: null,
    cwd: "",
    worktreeBranch: "",
    subagents: "",
    prompt: "",
    waitReason: "",
    currentTool: "",
    sessionId: "",
    lastTool: "",
    lastEditFile: "",
    lastActivityAtSec: null,
    currentToolSubject: "",
    lastToolSubject: "",
    lastToolError: "",
    contextUsedPct: null,
    userLabel: "",
    background: "",
    backgroundUntilSec: null,
    ...overrides,
  };
}

// --- formatElapsed ---

test("formatElapsed: null → middle dot", () => {
  assertEquals(formatElapsed(null, 1700000000), "·");
});

test("formatElapsed: clock skew (negative diff) → middle dot", () => {
  assertEquals(formatElapsed(1700000100, 1700000000), "·");
});

test("formatElapsed: seconds bucket", () => {
  assertEquals(formatElapsed(1700000000, 1700000000), "0s");
  assertEquals(formatElapsed(1700000000, 1700000059), "59s");
});

test("formatElapsed: minutes bucket (floor)", () => {
  assertEquals(formatElapsed(1700000000, 1700000060), "1m");
  assertEquals(formatElapsed(1700000000, 1700000119), "1m");
  assertEquals(formatElapsed(1700000000, 1700003599), "59m");
});

test("formatElapsed: hours bucket (floor)", () => {
  assertEquals(formatElapsed(1700000000, 1700003600), "1h");
  assertEquals(formatElapsed(1700000000, 1700010800), "3h");
});

// --- statusColor / statusShort / statusIcon ---

test("statusColor: known statuses", () => {
  assertEquals(statusColor("running"), "#73c1a9");
  assertEquals(statusColor("waiting"), "#ac8b83");
  assertEquals(statusColor("idle"), "#545c8c");
  assertEquals(statusColor("error"), "#ff9494");
});

test("statusColor: unknown → Normal fg", () => {
  assertEquals(statusColor(""), "#9ea3c0");
});

test("statusShort: known statuses", () => {
  assertEquals(statusShort("running"), "run");
  assertEquals(statusShort("waiting"), "wait");
  assertEquals(statusShort("idle"), "idle");
  assertEquals(statusShort("error"), "err");
  assertEquals(statusShort(""), "");
});

test("statusIcon: known statuses", () => {
  assertEquals(statusIcon("running"), "●");
  assertEquals(statusIcon("waiting"), "◐");
  assertEquals(statusIcon("idle"), "○");
  assertEquals(statusIcon("error"), "\u{F0156}");
  assertEquals(statusIcon(""), " ");
});

// --- summaryOf ---

test("summaryOf: waiting preserves the session topic", () => {
  assertEquals(
    summaryOf(mkRow({ status: "waiting", waitReason: "perm", prompt: "p" })),
    "p",
  );
});

test("summaryOf: error preserves the session topic", () => {
  assertEquals(
    summaryOf(mkRow({ status: "error", waitReason: "err", prompt: "p" })),
    "p",
  );
});

test("summaryOf: a cached summary wins in every state", () => {
  for (const status of ["running", "idle", "waiting", "error"] as const) {
    assertEquals(
      summaryOf({
        ...mkRow({ status, prompt: "依頼", waitReason: "待機理由" }),
        sessionSummary: "セッションの要約",
      }),
      "セッションの要約",
    );
  }
});

test("summaryOf: waiting falls back to prompt if wait_reason empty", () => {
  assertEquals(
    summaryOf(mkRow({ status: "waiting", waitReason: "", prompt: "hi" })),
    "hi",
  );
});

test("summaryOf: running uses prompt", () => {
  assertEquals(
    summaryOf(mkRow({ status: "running", prompt: "go" })),
    "go",
  );
});

test("summaryOf: empty fallback → middle dot", () => {
  assertEquals(summaryOf(mkRow({ status: "idle" })), "·");
});

test("summaryOf: returns full prompt without length cap", () => {
  const long = "a".repeat(200);
  assertEquals(summaryOf(mkRow({ prompt: long })), long);
});

test("summaryOf: preserves full CJK prompt (caller truncates by width)", () => {
  const jp =
    "提出したPRが他のPRをマージしたらコンフリクトしたので適切に修正したい";
  assertEquals(summaryOf(mkRow({ prompt: jp })), jp);
});

// --- parseGitLocation ---

test("parseGitLocation: main checkout has no worktree", () => {
  assertEquals(
    parseGitLocation("/src/dotfiles\n/src/dotfiles/.git\n/src/dotfiles/.git\n"),
    {
      repo: "dotfiles",
      worktree: "",
      gitDir: "/src/dotfiles/.git",
      commonDir: "/src/dotfiles/.git",
    },
  );
});

test("parseGitLocation: linked worktree names the repo after the common dir", () => {
  assertEquals(
    parseGitLocation(
      "/src/dotfiles-worktrees/obsidian\n" +
        "/src/dotfiles/.git/worktrees/obsidian\n/src/dotfiles/.git\n",
    ),
    {
      repo: "dotfiles",
      worktree: "obsidian",
      gitDir: "/src/dotfiles/.git/worktrees/obsidian",
      commonDir: "/src/dotfiles/.git",
    },
  );
});

test("parseGitLocation: bare repo.git with a linked worktree drops .git", () => {
  assertEquals(
    parseGitLocation(
      "/src/wt\n/src/repo.git/worktrees/wt\n/src/repo.git\n",
    ),
    {
      repo: "repo",
      worktree: "wt",
      gitDir: "/src/repo.git/worktrees/wt",
      commonDir: "/src/repo.git",
    },
  );
});

test("parseGitLocation: .bare layout names the repo after its parent", () => {
  assertEquals(
    parseGitLocation(
      "/src/repo/main\n/src/repo/.bare/worktrees/main\n/src/repo/.bare\n",
    ),
    {
      repo: "repo",
      worktree: "main",
      gitDir: "/src/repo/.bare/worktrees/main",
      commonDir: "/src/repo/.bare",
    },
  );
});

test("parseGitLocation: submodule is named after its module dir", () => {
  assertEquals(
    parseGitLocation(
      "/src/qmk/lib/chibios\n/src/qmk/.git/modules/lib/chibios\n" +
        "/src/qmk/.git/modules/lib/chibios\n",
    ),
    {
      repo: "chibios",
      worktree: "",
      gitDir: "/src/qmk/.git/modules/lib/chibios",
      commonDir: "/src/qmk/.git/modules/lib/chibios",
    },
  );
});

test("parseGitLocation: fewer than three lines → null", () => {
  assertEquals(parseGitLocation(""), null);
  assertEquals(parseGitLocation("/src/a\n/src/a/.git\n"), null);
});

// --- branchFromHead ---

test("branchFromHead: a ref yields the branch, slashes and all", () => {
  assertEquals(branchFromHead("ref: refs/heads/main\n"), "main");
  assertEquals(branchFromHead("ref: refs/heads/feat/bar\n"), "feat/bar");
});

test("branchFromHead: a detached HEAD yields the empty string", () => {
  // Matches what `git symbolic-ref --short HEAD` did: exit non-zero, read "".
  assertEquals(
    branchFromHead("9bd0f1e2c3d4a5b6978899aabbccddeeff001122\n"),
    "",
  );
});

test("branchFromHead: an empty or unreadable HEAD yields the empty string", () => {
  assertEquals(branchFromHead(""), "");
  assertEquals(branchFromHead("   \n"), "");
});

test("branchFromHead: a ref outside refs/heads is not a branch", () => {
  assertEquals(branchFromHead("ref: refs/remotes/origin/main\n"), "");
});

// --- paneDir ---

test("paneDir: pane_current_path wins over a moved @pane_cwd", () => {
  assertEquals(
    paneDir(mkRow({ currentPath: "/src/app", cwd: "/tmp/scratchpad" })),
    "/src/app",
  );
});

test("paneDir: @pane_cwd covers an empty pane_current_path", () => {
  assertEquals(paneDir(mkRow({ cwd: "/src/app" })), "/src/app");
});

// --- locationParts ---

test("locationParts: git lookup result wins over the cwd basename", () => {
  assertEquals(
    locationParts(mkRow({
      cwd: "/src/dotfiles/home/programs",
      repoName: "dotfiles",
      worktreeName: "",
      worktreeBranch: "main",
    })),
    { repo: "dotfiles", worktree: "", branch: "main" },
  );
});

test("locationParts: without a lookup the cwd basename stands in", () => {
  assertEquals(
    locationParts(mkRow({ cwd: "/src/dotfiles", worktreeBranch: "main" })),
    { repo: "dotfiles", worktree: "", branch: "main" },
  );
});

test("locationParts: the basename comes from pane_current_path first", () => {
  assertEquals(
    locationParts(mkRow({ currentPath: "/src/notes", cwd: "/tmp/work" })).repo,
    "notes",
  );
});

test("locationParts: nothing known → middle dot in repo", () => {
  assertEquals(locationParts(mkRow()), { repo: "·", worktree: "", branch: "" });
});

// --- repoLabel ---

test("repoLabel: fits → unchanged", () => {
  assertEquals(repoLabel("storycap-testrun", "t3", 24), {
    head: "storycap-testrun",
    suffix: "(t3)",
  });
});

test("repoLabel: over budget keeps the worktree and cuts the repo", () => {
  const label = repoLabel("storycap-testrun", "t3", 12);
  assertEquals(label, { head: "storyca…", suffix: "(t3)" });
  assertEquals(label.head.length + label.suffix.length, 12);
});

test("repoLabel: a suffix that alone fills the budget is cut with the name", () => {
  assertEquals(repoLabel("repo", "a-very-long-worktree", 10), {
    head: "repo(a-ve…",
    suffix: "",
  });
});

test("repoLabel: no worktree → plain truncation", () => {
  assertEquals(repoLabel("storycap-testrun", "", 8), {
    head: "storyca…",
    suffix: "",
  });
});

// --- fitLocation ---

const locCells = (l: { head: string; suffix: string; branch: string }) =>
  stringCells(l.head) + stringCells(l.suffix) +
  (l.branch ? stringCells(" · ") + stringCells(l.branch) : 0);

test("fitLocation: repo and branch that fit stay whole", () => {
  assertEquals(fitLocation("personal-feed", "", "feat/ui-refresh", 43), {
    head: "personal-feed",
    suffix: "",
    branch: "feat/ui-refresh",
  });
});

test("fitLocation: a branch named like the worktree is shown once", () => {
  assertEquals(
    fitLocation("dotfiles", "hermes-trace", "hermes-trace", 43),
    {
      head: "dotfiles",
      suffix: "(hermes-trace)",
      branch: "",
    },
  );
});

test("fitLocation: the branch gives way before the repo and the worktree", () => {
  const loc = fitLocation(
    "obsidian-web-clip",
    "pstack",
    "refactor/refetch-module-pstack",
    43,
  );
  assertEquals(loc, {
    head: "obsidian-web-clip",
    suffix: "(pstack)",
    branch: "refactor/refet…",
  });
  assertEquals(locCells(loc), 43);
});

test("fitLocation: past 8 branch cells the repo gives way", () => {
  const loc = fitLocation(
    "vitest-mutation-testing-sandbox",
    "vitant-yaml-speed",
    "experiment/yaml-speed-h3-01",
    43,
  );
  assertEquals(loc, {
    head: "vitest-mutat…",
    suffix: "(vitant-yaml-speed)",
    branch: "experim…",
  });
  assertEquals(locCells(loc), 43);
});

test("fitLocation: a short branch keeps its full name while the repo is cut", () => {
  const loc = fitLocation("リポジトリ名がとても長いもの", "", "main", 20);
  assertEquals(loc, { head: "リポジトリ名…", suffix: "", branch: "main" });
  assertEquals(locCells(loc), 20);
});

test("fitLocation: a worktree too long for the room drops the branch and is cut with the repo", () => {
  assertEquals(
    fitLocation("repo", "a-very-long-worktree-name-here", "main", 20),
    { head: "repo(a-very-long-wo…", suffix: "", branch: "" },
  );
});

test("fitLocation: no worktree and no branch → plain truncation", () => {
  assertEquals(
    fitLocation("vitant-formbricks-minimal-diagnostic", "", "", 30),
    { head: "vitant-formbricks-minimal-dia…", suffix: "", branch: "" },
  );
});

// --- parseSubagents ---

test("parseSubagents: empty → empty array", () => {
  assertEquals(parseSubagents(""), []);
});

test("parseSubagents: single entry", () => {
  assertEquals(parseSubagents("Explore:a1"), [{ type: "Explore", id: "a1" }]);
});

test("parseSubagents: multiple entries", () => {
  assertEquals(parseSubagents("Explore:a1|Plan:b2|Explore:c3"), [
    { type: "Explore", id: "a1" },
    { type: "Plan", id: "b2" },
    { type: "Explore", id: "c3" },
  ]);
});

test("parseSubagents: malformed segment without colon → type only", () => {
  assertEquals(parseSubagents("bogus"), [{ type: "bogus", id: "" }]);
});

test("parseSubagents: trailing pipe filtered", () => {
  assertEquals(parseSubagents("A:1|"), [{ type: "A", id: "1" }]);
});

// --- renderSubagentTree ---

test("renderSubagentTree: empty → middle dot", () => {
  assertEquals(renderSubagentTree([]), "·");
});

test("renderSubagentTree: single entry → type name only", () => {
  assertEquals(
    renderSubagentTree([{ type: "Explore", id: "a1" }]),
    "Explore",
  );
});

test("renderSubagentTree: multiple types → comma-separated", () => {
  const result = renderSubagentTree([
    { type: "Explore", id: "a1" },
    { type: "Plan", id: "b2" },
    { type: "Researcher", id: "c3" },
  ]);
  assertEquals(result, "Explore, Plan, Researcher");
});

test("renderSubagentTree: same type aggregates with ×N", () => {
  const result = renderSubagentTree([
    { type: "Explore", id: "a1" },
    { type: "Explore", id: "b2" },
    { type: "Plan", id: "c3" },
  ]);
  assertEquals(result, "Explore ×2, Plan");
});

// --- basename ---

test("basename: typical path returns final segment", () => {
  assertEquals(basename("/a/b/file.ts"), "file.ts");
});

test("basename: trailing slash stripped", () => {
  assertEquals(basename("/a/b/c/"), "c");
});

test("basename: empty string returns empty", () => {
  assertEquals(basename(""), "");
});

test("basename: root slash returns root", () => {
  assertEquals(basename("/"), "/");
});

test("basename: no slash returns entire string", () => {
  assertEquals(basename("bare.txt"), "bare.txt");
});

// --- toolSegmentText ---

test("toolSegmentText: no tool → empty string", () => {
  assertEquals(toolSegmentText(mkRow()), "");
});

test("toolSegmentText: currentTool without subject → tool name only", () => {
  assertEquals(
    toolSegmentText(mkRow({ currentTool: "Bash" })),
    "Bash",
  );
});

test("toolSegmentText: currentTool with subject → `tool(subject)`", () => {
  assertEquals(
    toolSegmentText(
      mkRow({ currentTool: "Bash", currentToolSubject: "pnpm test" }),
    ),
    "Bash(pnpm test)",
  );
});

test("toolSegmentText: lastTool without subject → bare tool name", () => {
  assertEquals(
    toolSegmentText(mkRow({ lastTool: "Edit" })),
    "Edit",
  );
});

test("toolSegmentText: lastTool with subject → `tool(subject)`", () => {
  assertEquals(
    toolSegmentText(
      mkRow({ lastTool: "Grep", lastToolSubject: "foo.*bar" }),
    ),
    "Grep(foo.*bar)",
  );
});

test("toolSegmentText: lastTool with error (no subject) appends ` <mark> <error>`", () => {
  assertEquals(
    toolSegmentText(
      mkRow({ lastTool: "Bash", lastToolError: "Exit code 1" }),
    ),
    "Bash \u{F0156} Exit code 1",
  );
});

test("toolSegmentText: lastTool with subject + error → `tool(subject) <mark> error`", () => {
  assertEquals(
    toolSegmentText(
      mkRow({
        lastTool: "Bash",
        lastToolSubject: "pnpm test",
        lastToolError: "Exit code 1",
      }),
    ),
    "Bash(pnpm test) \u{F0156} Exit code 1",
  );
});

test("toolSegmentText: currentTool takes precedence over lastTool", () => {
  assertEquals(
    toolSegmentText(
      mkRow({
        currentTool: "Grep",
        currentToolSubject: "TODO",
        lastTool: "Bash",
        lastToolSubject: "pnpm test",
        lastToolError: "Exit code 1",
      }),
    ),
    "Grep(TODO)",
  );
});

test("toolSegmentText: Edit-family with empty lastToolSubject (delegates to file segment)", () => {
  // SUBJECT_EXTRACTORS returns "" for Edit/Write/MultiEdit, so lastToolSubject
  // is empty and the tool segment renders without the basename. The independent
  // `file` segment (populated from @pane_last_edit_file) shows the target path.
  assertEquals(
    toolSegmentText(
      mkRow({
        lastTool: "Edit",
        lastToolSubject: "",
        lastEditFile: "/x/y/agentower.tsx",
      }),
    ),
    "Edit",
  );
});

test("formatRemainingRounded: hours round to the nearest, below an hour in minutes", () => {
  assertEquals(formatRemainingRounded(1000 + 2 * 3600 + 17 * 60, 1000), "2h");
  assertEquals(formatRemainingRounded(1000 + 4 * 3600 + 40 * 60, 1000), "5h");
  assertEquals(formatRemainingRounded(1000 + 3600 + 29 * 60, 1000), "1h");
  assertEquals(formatRemainingRounded(1000 + 3600 + 30 * 60, 1000), "2h");
  assertEquals(formatRemainingRounded(1000 + 3600, 1000), "1h");
  assertEquals(formatRemainingRounded(1000 + 42 * 60 + 30, 1000), "42m");
  assertEquals(formatRemainingRounded(1000 + 59, 1000), "<1m");
});

test("formatRemaining: sub-minute renders <1m", () => {
  assertEquals(formatRemaining(1059, 1000), "<1m");
  assertEquals(formatRemaining(1001, 1000), "<1m");
});

test("formatRemaining: minutes below an hour", () => {
  assertEquals(formatRemaining(1000 + 12 * 60, 1000), "12m");
  assertEquals(formatRemaining(1000 + 60, 1000), "1m");
  assertEquals(formatRemaining(1000 + 3599, 1000), "59m");
});

test("formatRemaining: hours carry minutes", () => {
  assertEquals(formatRemaining(1000 + 3 * 3600 + 47 * 60, 1000), "3h47m");
  assertEquals(formatRemaining(1000 + 3600, 1000), "1h");
  assertEquals(formatRemaining(1000 + 86399, 1000), "23h59m");
});

test("formatRemaining: a past timestamp falls through to <1m", () => {
  // UsageFooter screens expired windows out before calling this, so the value
  // is never rendered — the case is pinned only so a future caller that skips
  // that screening fails loudly in review rather than silently here.
  assertEquals(formatRemaining(900, 1000), "<1m");
  assertEquals(formatRemaining(1000, 1000), "<1m");
});

test("formatRemaining: a day or more renders whole days", () => {
  assertEquals(formatRemaining(1000 + 86400, 1000), "1d");
  assertEquals(formatRemaining(1000 + 2 * 86400 + 5 * 3600, 1000), "2d");
});

// --- formatElapsed (days) / elapsedSource ---

test("formatElapsed: a day or more renders whole days", () => {
  assertEquals(formatElapsed(0, 86399), "23h");
  assertEquals(formatElapsed(0, 86400), "1d");
  assertEquals(formatElapsed(0, 86400 * 12 + 5), "12d");
});

test("formatElapsed: days cap at 99d so the 3-cell column never widens", () => {
  assertEquals(formatElapsed(0, 86400 * 99), "99d");
  assertEquals(formatElapsed(0, 86400 * 400), "99d");
});

test("elapsedSource: running counts from the prompt", () => {
  assertEquals(
    elapsedSource(
      mkRow({ status: "running", startedAtSec: 100, lastActivityAtSec: 200 }),
    ),
    100,
  );
});

test("elapsedSource: waiting / idle / error / unknown count from last activity", () => {
  for (const status of ["waiting", "idle", "error", ""] as const) {
    assertEquals(
      elapsedSource(
        mkRow({ status, startedAtSec: 100, lastActivityAtSec: 200 }),
      ),
      200,
      status,
    );
  }
});

test("freeCommandLabel: a window of one pane is its command alone", () => {
  assertEquals(freeCommandLabel("zsh", []), "zsh");
});

test("freeCommandLabel: the other panes' commands follow after a plus", () => {
  assertEquals(freeCommandLabel("zsh", ["node"]), "zsh  + node");
  assertEquals(freeCommandLabel("zsh", ["node", "zsh"]), "zsh  + node, zsh");
});

test("elapsedSource: missing timestamp → null", () => {
  assertEquals(elapsedSource(mkRow({ status: "running" })), null);
  assertEquals(elapsedSource(mkRow({ status: "idle" })), null);
});
