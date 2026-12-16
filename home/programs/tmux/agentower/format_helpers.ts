// Pure formatters used by the Agentower UI: status accessors, elapsed-time
// formatter, path/branch utilities, summary/tool-segment text, and subagent
// list parsing/rendering. Extracted from agentower.tsx so each helper can be
// unit-tested without react / ink at parse time.

import { type PaneRow, type PaneStatus, STATUS_META } from "./pane_row.ts";
import { stringCells, truncateToCells } from "./cell_width.ts";

// Elapsed seconds → "Ns" / "Nm" / "Nh" / "Nd" / "·" (middle dot placeholder).
// Capped at 99d so the result never outgrows the row's 3-cell elapsed column.
export function formatElapsed(
  startedAtSec: number | null,
  nowSec: number,
): string {
  if (startedAtSec === null) return "·";
  const d = nowSec - startedAtSec;
  if (d < 0) return "·";
  if (d < 60) return `${d}s`;
  if (d < 3600) return `${Math.floor(d / 60)}m`;
  if (d < 86400) return `${Math.floor(d / 3600)}h`;
  return `${Math.min(99, Math.floor(d / 86400))}d`;
}

// Timestamp the row's elapsed column counts from: a running pane is timed from
// its prompt (how long this turn has been working), every other state from the
// last activity (how long it has been waiting on the user, or left alone).
export function elapsedSource(row: PaneRow): number | null {
  return row.status === "running" ? row.startedAtSec : row.lastActivityAtSec;
}

// formatElapsed is not reused here: its 1h granularity collapses the whole
// last hour before a reset into "1h", and that hour is exactly when the
// remaining time changes what the reader does next.
// Callers screen out elapsed windows first (UsageFooter renders those as "--"),
// so no past-timestamp branch lives here — a second source for that literal
// would be one more place to keep in sync.
export function formatRemaining(
  resetsAtSec: number,
  nowSec: number,
): string {
  const d = resetsAtSec - nowSec;
  if (d < 60) return "<1m";
  if (d < 3600) return `${Math.floor(d / 60)}m`;
  if (d < 86400) {
    const h = Math.floor(d / 3600);
    const m = Math.floor((d % 3600) / 60);
    return m === 0 ? `${h}h` : `${h}h${m}m`;
  }
  return `${Math.floor(d / 86400)}d`;
}

// The sidebar's Usage card has four cells for the 5h countdown, so past the
// first hour it rounds to the nearest hour: 4h40m reads as "5h", where
// formatRemaining's floor would say "4h" and hide that most of an hour is left.
export function formatRemainingRounded(
  resetsAtSec: number,
  nowSec: number,
): string {
  const d = resetsAtSec - nowSec;
  if (d < 3600) return formatRemaining(resetsAtSec, nowSec);
  return `${Math.round(d / 3600)}h`;
}

export function statusColor(status: PaneStatus): string {
  return STATUS_META[status].color;
}

export function statusShort(status: PaneStatus): string {
  return STATUS_META[status].short;
}

export function statusIcon(status: PaneStatus): string {
  return STATUS_META[status].icon;
}

// Basename of a path ("/" → "/", "" → "", "/a/b/c" → "c").
export function basename(path: string): string {
  if (!path) return "";
  const trimmed = path.replace(/\/+$/, "");
  if (!trimmed) return "/";
  const idx = trimmed.lastIndexOf("/");
  return idx === -1 ? trimmed : trimmed.slice(idx + 1);
}

export interface GitLocation {
  repo: string;
  worktree: string;
  // Where this checkout's HEAD lives. For a linked worktree that is
  // .git/worktrees/<name>, which is the file `git symbolic-ref HEAD` reads, so
  // branchFromHead over it is equivalent to running git and costs no process.
  gitDir: string;
  // Shared by every worktree of the repository: config and remote refs.
  commonDir: string;
}

// Parse `git rev-parse --path-format=absolute --show-toplevel --git-dir
// --git-common-dir`. The repo is named after the common dir because the
// toplevel of a linked worktree is the worktree's own directory. A common dir
// whose name starts with "." (`.git`, `.bare`) sits inside the project
// directory, so the parent carries the name; otherwise it is the repository
// directory itself (`repo.git`, a submodule's `modules/<name>`).
export function parseGitLocation(stdout: string): GitLocation | null {
  const [top, gitDir, commonDir] = stdout.trim().split("\n");
  if (!top || !gitDir || !commonDir) return null;
  const common = basename(commonDir);
  const repo = common.startsWith(".")
    ? basename(commonDir.replace(/\/+$/, "").replace(/\/[^/]*$/, ""))
    : common.replace(/\.git$/, "");
  return {
    repo,
    worktree: gitDir === commonDir ? "" : basename(top),
    gitDir,
    commonDir,
  };
}

// The branch a HEAD file names, or "" when it points at a commit rather than a
// ref. `git symbolic-ref --short HEAD` exits non-zero on a detached HEAD, and
// the caller turned that into "" as well.
export function branchFromHead(headText: string): string {
  const ref = /^ref:\s+refs\/heads\/(.+)$/.exec(headText.trim());
  return ref ? ref[1] : "";
}

// The directory a row stands for. Claude's @pane_cwd follows every `cd` of its
// Bash tool, which leaves the agent process where it started, so @pane_cwd only
// covers an empty pane_current_path. `EnterWorktree` and `claude -w` move the
// process, and pane_current_path with it.
export function paneDir(row: PaneRow): string {
  return row.currentPath || row.cwd;
}

// Location columns for the row renderer. `repoName` is absent until
// fetchPanes' git lookup lands (and in unit fixtures), so the directory's
// basename stands in. When everything is empty, repo carries the "·" placeholder
// so the row is never blank.
export function locationParts(
  row: PaneRow,
): { repo: string; worktree: string; branch: string } {
  const repo = row.repoName || basename(paneDir(row));
  const worktree = row.worktreeName ?? "";
  const branch = row.worktreeBranch;
  if (!repo && !branch) return { repo: "·", worktree: "", branch: "" };
  return { repo, worktree, branch };
}

// Repo column text within `maxCells`: the `(worktree)` suffix survives and
// the repo name gives way first, because the worktree is what tells two rows
// of the same repository apart. Only a suffix that cannot fit on its own is
// cut together with the name.
export function repoLabel(
  repo: string,
  worktree: string,
  maxCells: number,
): { head: string; suffix: string } {
  const suffix = worktree ? `(${worktree})` : "";
  if (stringCells(repo + suffix) <= maxCells) return { head: repo, suffix };
  const room = maxCells - stringCells(suffix);
  if (suffix && room >= 1) {
    return { head: truncateToCells(repo, room), suffix };
  }
  return { head: truncateToCells(repo + suffix, maxCells), suffix: "" };
}

// Narrowest a branch is cut to before the repo name starts giving way.
const LOCATION_BRANCH_MIN = 8;
export const LOCATION_SEP = " · ";

// A row's location, `repo(worktree) · branch`, within `maxCells`.
// The worktree survives as in repoLabel; the branch gives way first, because
// its prefix (`fix/`, `refactor/`) still reads when cut and the repo name is
// what the user scans for. A branch named like the worktree adds nothing.
export function fitLocation(
  repo: string,
  worktree: string,
  branch: string,
  maxCells: number,
): { head: string; suffix: string; branch: string } {
  const suffix = worktree ? `(${worktree})` : "";
  const b = branch && branch !== worktree ? branch : "";
  const fixed = stringCells(suffix) + (b ? stringCells(LOCATION_SEP) : 0);
  if (stringCells(repo) + fixed + stringCells(b) <= maxCells) {
    return { head: repo, suffix, branch: b };
  }
  if (b) {
    const branchCells = Math.min(
      stringCells(b),
      Math.max(LOCATION_BRANCH_MIN, maxCells - stringCells(repo) - fixed),
    );
    const room = maxCells - fixed - branchCells;
    if (room >= 1) {
      return {
        head: truncateToCells(repo, room),
        suffix,
        branch: truncateToCells(b, branchCells),
      };
    }
  }
  const label = repoLabel(repo, worktree, maxCells);
  return { ...label, branch: "" };
}

export function freeCommandLabel(command: string, others: string[]): string {
  return others.length > 0 ? `${command}  + ${others.join(", ")}` : command;
}

export function summaryOf(row: PaneRow): string {
  return row.sessionSummary || row.prompt || "·";
}

// Same glyph as STATUS_META.error.icon, deliberately not shared: that one marks
// a pane's status in row 1, this one separates a tool name from its error text
// in row 2, and either could change without the other. (U+2716 ✖ is absent from
// CaskaydiaCove Nerd Font Mono, so the CJK fallback drew it double-width.)
const ERROR_MARK = "\u{F0156}"; // nf-md-close

// Row-2 tool segment text: "<tool>[(<subject>)][ <ERROR_MARK> <error>]". Same
// text for current and last tools — the caller distinguishes them by color
// (DOGRUN.sandy for current, DOGRUN.fgDim for last). Returns "" when no tool
// has run.
export function toolSegmentText(row: PaneRow): string {
  const tool = row.currentTool || row.lastTool;
  if (!tool) return "";
  const subject = row.currentTool
    ? row.currentToolSubject
    : row.lastToolSubject;
  const base = subject ? `${tool}(${subject})` : tool;
  if (!row.currentTool && row.lastToolError) {
    return `${base} ${ERROR_MARK} ${row.lastToolError}`;
  }
  return base;
}

// Parse @pane_subagents pipe-sep "Type:id|Type:id" list into entries.
// Empty list → empty array. Malformed segments (no ':') treated as type only.
export interface SubagentEntry {
  type: string;
  id: string;
}
export function parseSubagents(raw: string): SubagentEntry[] {
  if (!raw) return [];
  return raw.split("|").filter(Boolean).map((seg) => {
    const colonIdx = seg.indexOf(":");
    if (colonIdx === -1) return { type: seg, id: "" };
    return { type: seg.slice(0, colonIdx), id: seg.slice(colonIdx + 1) };
  });
}

// Render subagent list grouped by type with ×N count (e.g. "Explore ×2, Plan").
// Single occurrences render bare type name; identical types aggregate into ×N.
// Empty input returns "·" placeholder. In-segment separator is ", " to
// distinguish from the outer Row2 separator " · ".
export function renderSubagentTree(entries: SubagentEntry[]): string {
  if (entries.length === 0) return "·";
  const counts = new Map<string, number>();
  const order: string[] = [];
  for (const e of entries) {
    if (!counts.has(e.type)) order.push(e.type);
    counts.set(e.type, (counts.get(e.type) ?? 0) + 1);
  }
  return order
    .map((t) => (counts.get(t)! > 1 ? `${t} ×${counts.get(t)}` : t))
    .join(", ");
}

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

// Local time, as the user reads a clock: `11/16 09:05`.
export function formatSavedAt(sec: number): string {
  const date = new Date(sec * 1000);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(date.getMonth() + 1)}/${two(date.getDate())} ` +
    `${two(date.getHours())}:${two(date.getMinutes())}`;
}
