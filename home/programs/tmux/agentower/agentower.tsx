// Agentower: the tmux prefix+e popup that lists AI agent panes.
// ink + React on Bun. SSOT: @pane_* tmux pane options written by claude-pane-status.ts.

import { spawn } from "node:child_process";
import {
  appendFile,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { useEffect, useRef, useState } from "react";
import { readSessionSummary } from "../../agents/memo/summary-cache.ts";
import { Box, type Key, render, Text, useApp, useInput, useStdout } from "ink";
import { run } from "../../agents/lib/proc.ts";

// ---- Types + row parsing SSOT ----

// PaneRow / PaneStatus / STATUS_META / TMUX_FORMAT / parseRow live in
// pane_row.ts so non-TUI tooling (agentower-doctor.ts, tests) can reuse them
// without dragging in React + Ink at import time.
import {
  type Agent,
  expireBackground,
  type FreeWindow,
  isLivePaneCommand,
  isStartupCodex,
  nextUserLabel,
  PANE_SNAPSHOT_FORMAT,
  type PaneRow,
  type PaneStatus,
  parsePaneSnapshot,
  parseRow,
  selectFreeWindows,
  selectPaneRows,
  STATUS_META,
  TMUX_FORMAT,
  USER_LABEL_CYCLE,
  USER_LABEL_META,
  type UserLabel,
} from "./pane_row.ts";
export {
  type Agent,
  isLivePaneCommand,
  nextUserLabel,
  type PaneRow,
  type PaneStatus,
  parseRow,
  STATUS_META,
  TMUX_FORMAT,
  USER_LABEL_CYCLE,
  USER_LABEL_META,
  type UserLabel,
};

// Auto-refresh cadence. Both the list fetch (fetchPanes) and
// the preview capture (capturePane) re-run at this interval so the popup
// reflects pane status / prompt / subagents / elapsed time / preview without
// manual interaction.
const TICK_INTERVAL_MS = 1000;

// `a` moves the selection on every this many seconds, long enough to read the
// last few lines of a preview.
const AUTO_CYCLE_SECONDS = 5;
// An Enter this soon after an auto-cycle move was decided on the row before
// it: seeing a row and pressing a key takes a few hundred milliseconds.
const AUTO_ENTER_GRACE_MS = 500;

// ---- Pure helpers (extracted to sibling modules for unit testability) ----

import { sanitizeAnsi, truncateAnsiLine } from "./ansi.ts";
import { linkIssueRefs } from "./issue_links.ts";
import { stringCells, truncateToCells } from "./cell_width.ts";
import {
  basename,
  branchFromHead,
  type GitLocation,
  locationParts,
  paneDir,
  parseGitLocation,
} from "./format_helpers.ts";

import {
  Card,
  CARD_CHROME_COLS,
  type DirtyState,
  DOGRUN,
  emptyMessage,
  EmptyState,
  FreeWindowLine,
  HintBar,
  type ListScreen,
  PaneRowLine,
  previewFooterTokens,
  SidebarRowLine,
  type TaskProgress,
  UsageCard,
  usageCardRows,
  usageLayout,
  usageRowWidth,
  usageStackedCardRows,
  type UsageToken,
} from "./components.tsx";
import {
  type AgentUsage,
  hasLiveWindow,
  readAgentUsage,
  USAGE_AGENTS,
  usageAgentLabel,
} from "../shared/agent-usage.ts";
import { startupLogLine, trace } from "./trace.ts";
import { registerFollower, steppedPaneFor } from "./followers.ts";
import { parseProcesses } from "../shared/agent-presence.ts";
import {
  buildPrQuery,
  defaultBranchFromOriginHead,
  emptyPrCache,
  type FetchTargets,
  githubSlugFromConfig,
  issueSlugFromConfig,
  type LinkState,
  parseLinkState,
  parsePrCache,
  type PrCache,
  prCacheFromResponse,
  prCacheStale,
  prFetchDue,
  resolveRowPr,
  scanLinks,
  withPrAttention,
} from "./pr_status.ts";

// The ink + React module graph is ~100ms of this file's cost, and it is
// already evaluated by the time this line runs.
trace("ink-module-eval-done");

// ---- Full repaint ----

// incrementalRendering rewrites only the lines that differ from the last frame
// Ink wrote, but a resize lets the terminal rewrap the lines already on screen
// (WezTerm does on a narrowed pane), and what it left there is never written
// again. useStdout().write repaints the whole last frame after its payload, so
// this payload clears the screen first. The repaint waits for the resizes to
// stop because the frame for the final size is drawn up to a throttle later.
const CLEAR_SCREEN = "\x1b[2J\x1b[3J\x1b[H";
const RESIZE_SETTLE_MS = 150;

// ---- Usage footer layout gates ----

// The preview card keeps at least this many rows under the Usage card; below
// that the capture is too short to show a permission prompt, which is what the
// preview is mostly opened for.
const MIN_PREVIEW_CARD_ROWS = 8;

// The Usage card sits under the preview, so it needs a preview column wide
// enough for a bar-less row (42 cells for the 5h / 7d labels). Anything
// narrower would clip the columns the rows are laid out on.
function usageFits(usages: AgentUsage[], previewWidth: number): boolean {
  const inner = previewWidth - CARD_CHROME_COLS;
  const layout = usageLayout(usages, inner);
  return layout !== null && usageRowWidth(layout) <= inner;
}

// Rows the Usage card takes at `width`, or 0 when it does not fit there.
function usageRowsFor(usages: AgentUsage[], width: number): number {
  return usageFits(usages, width) ? usageCardRows(usages.length) : 0;
}

// Whether the preview sits beside or under the list, the Usage card must also
// leave it its minimum.
export function showUsageCard(
  usages: AgentUsage[],
  previewWidth: number,
  columnHeight: number,
): boolean {
  return usageFits(usages, previewWidth) &&
    columnHeight >= usageCardRows(usages.length) + MIN_PREVIEW_CARD_ROWS;
}

// Blank row above the list and the preview column, keeping the first card off
// the popup border.
const TOP_ROWS = 1;

const MIN_BODY_ROWS = 5;

// The list also gives up 2 rows to the key-hint bar and its marginTop. No
// floor: a body taller than what is left pushes the frame past the terminal,
// and Yoga then shrinks the list's rows into each other, so a short terminal
// gets a shorter list instead.
export function bodyHeightFor(totalRows: number): number {
  return Math.max(0, totalRows - TOP_ROWS - 2);
}

// Gutter between the list and the preview, spent as the preview's marginLeft.
const PREVIEW_GUTTER = 2;
// clampPreview floors its inner width at Math.max(10, width - 4), so a preview
// box narrower than this renders content wider than the box it sits in.
const MIN_PREVIEW = 14;

// Side by side, a 121-column popup leaves the preview 47 columns and cuts every
// line of a wider pane, so below this the preview goes under the list at full
// width instead.
const STACK_BELOW_COLS = 130;
// A stacked list stops growing at this share of the rows and scrolls instead,
// so a long list never squeezes the preview, and the preview a long list
// leaves is as tall as it gets.
const STACK_LIST_SHARE = 0.4;
// The sidebar's preview is opened on purpose, so the list keeps more of the
// column than the popup's does.
const SIDEBAR_LIST_SHARE = 0.65;
// Blank row between a stacked list and the card under it.
const STACK_GUTTER = 1;
// A stacked popup this short starts with the preview hidden.
const STACK_HIDE_PREVIEW_BELOW_ROWS = 32;

// From STACK_BELOW_COLS up, 60 % gives the list at least 78 columns and the
// preview at least 50, so neither needs a floor.
export function splitLayout(totalCols: number): {
  stacked: boolean;
  listWidth: number;
  previewWidth: number;
} {
  if (totalCols < STACK_BELOW_COLS) {
    const width = Math.max(0, totalCols);
    return {
      stacked: true,
      listWidth: width,
      previewWidth: width >= MIN_PREVIEW ? width : 0,
    };
  }
  const listWidth = Math.floor(totalCols * 0.6);
  return {
    stacked: false,
    listWidth,
    previewWidth: totalCols - listWidth - PREVIEW_GUTTER,
  };
}

// Every agent is read on every tick rather than cached: the files are a few
// hundred bytes and are rewritten by other processes, so there is no local
// signal that would tell Agentower its copy went stale.
export async function readAllAgentUsage(
  nowSec = Math.floor(Date.now() / 1000),
): Promise<AgentUsage[]> {
  const home = process.env.HOME;
  if (!home) return [];
  const all = await Promise.all(
    USAGE_AGENTS.map(async (agent) => ({
      agent,
      usage: await readAgentUsage(home, agent),
    })),
  );
  // Dropped here rather than at render time so the visibility gate and
  // UsageCard agree on what counts as a row — a file with no live window would
  // otherwise cost a body row and draw only "--" into it.
  return all.flatMap(({ agent, usage }) =>
    usage !== null && hasLiveWindow(usage, nowSec)
      ? [{ ...usage, agent: usageAgentLabel(agent) }]
      : []
  );
}

export interface ListWindow {
  offset: number;
  count: number;
  above: number;
  below: number;
  scrolling: boolean;
}

// A four-row card: the two content rows between blank padding rows.
export const CARD_ROWS = 4;

// Which panes fit in `height` rows.
// On overflow the `↑ N more` / `↓ N more` lines are reserved even at count 0,
// so the window does not resize as the selection moves. Letting Yoga shrink
// an overflowing list instead collapses rows unevenly and overlaps each pane's
// rows.
export function visibleWindow(
  total: number,
  selected: number,
  height: number,
  prevOffset: number,
): ListWindow {
  if (total * CARD_ROWS <= height) {
    return { offset: 0, count: total, above: 0, below: 0, scrolling: false };
  }
  const count = Math.floor((height - 2) / CARD_ROWS);
  // Too short for a card between the indicators: the selected card alone
  // when it fits, else nothing, since a row drawn past `height` lands on the
  // next one.
  if (count < 1) {
    return {
      offset: selected,
      count: height >= CARD_ROWS ? 1 : 0,
      above: 0,
      below: 0,
      scrolling: false,
    };
  }
  let offset = Math.min(Math.max(0, prevOffset), total - count);
  if (selected < offset) offset = selected;
  else if (selected >= offset + count) offset = selected - count + 1;
  return {
    offset,
    count,
    above: offset,
    below: total - offset - count,
    scrolling: true,
  };
}

// Rows of a stacked list and of the preview area under it, out of `avail`.
// A scrolling list takes only the rows its cards and indicators use, because
// the remainder of the cap would sit blank above the preview. A shorter list
// still takes a scrolling list's height: handing the spare rows to the preview
// would stretch it a card taller per missing pane and move its top edge as
// panes come and go.
function stackedRows(opts: {
  avail: number;
  total: number;
  previewWidth: number;
  preview: boolean;
  usageRows: number;
  listShare: number;
  // The sidebar's preview is opened on purpose, so a short list hands it
  // every row it does not use.
  shrinkToCards: boolean;
}): { bodyHeight: number; previewRows: number } {
  const { avail, total } = opts;
  const listOnly = { bodyHeight: avail, previewRows: 0 };
  if (opts.previewWidth === 0) return listOnly;
  if (total === 0 || !opts.preview) {
    const bodyHeight = avail - STACK_GUTTER - opts.usageRows;
    return opts.usageRows > 0 && bodyHeight >= MIN_BODY_ROWS
      ? { bodyHeight, previewRows: opts.usageRows }
      : listOnly;
  }
  const content = total * CARD_ROWS;
  const cap = Math.min(
    Math.floor(avail * opts.listShare),
    avail - STACK_GUTTER - MIN_PREVIEW_CARD_ROWS,
  );
  const scrolls = cap >= CARD_ROWS + 2;
  const scrollingHeight = () => {
    // A list that can never fit, so the window takes the scrolling branch.
    const { count } = visibleWindow(Infinity, 0, cap, 0);
    return count * CARD_ROWS + 2;
  };
  let bodyHeight: number;
  if (content <= cap) {
    bodyHeight = scrolls && !opts.shrinkToCards
      ? Math.max(content, scrollingHeight())
      : content;
  } else if (scrolls) {
    bodyHeight = scrollingHeight();
  } else {
    return listOnly;
  }
  return { bodyHeight, previewRows: avail - bodyHeight - STACK_GUTTER };
}

export interface ListGeometry {
  stacked: boolean;
  listWidth: number;
  previewWidth: number;
  topRows: number;
  bodyHeight: number;
  // Rows for the preview and the Usage card: the column beside the list, or
  // the area under a stacked one.
  previewRows: number;
  // Whether the preview card is drawn; `p` asks for the opposite.
  previewShown: boolean;
  view: ListWindow;
}

// Shared by the render and the mouse handler so a click is hit-tested against
// the same rows the frame was drawn with.
export function listGeometry(opts: {
  columns: number;
  rows: number;
  total: number;
  selected: number;
  prevOffset: number;
  // Rows the Usage card takes when it fits the width; only a stacked list
  // with no preview under it reads it.
  usageRows?: number;
  // What `p` chose; null leaves it to the height.
  previewOverride?: boolean | null;
  // The WezTerm sidebar: one column at any width, and the preview closed
  // until `p` opens it.
  sidebar?: boolean;
}): ListGeometry {
  const sidebar = opts.sidebar ?? false;
  const split = sidebar
    ? {
      stacked: true,
      listWidth: opts.columns,
      previewWidth: opts.columns >= MIN_PREVIEW ? opts.columns : 0,
    }
    : splitLayout(opts.columns);
  const { stacked } = split;
  // An empty list has no preview to hide, and hiding would take its Usage
  // card with it where `p` cannot bring it back.
  const wanted = opts.total === 0 ||
    (opts.previewOverride ??
      (!sidebar && !(stacked && opts.rows < STACK_HIDE_PREVIEW_BELOW_ROWS)));
  const listWidth = stacked || wanted ? split.listWidth : opts.columns;
  const previewWidth = stacked || wanted ? split.previewWidth : 0;
  const topRows = TOP_ROWS;
  const avail = bodyHeightFor(opts.rows);
  const { bodyHeight, previewRows } = stacked
    ? stackedRows({
      avail,
      total: opts.total,
      previewWidth,
      preview: wanted,
      usageRows: opts.usageRows ?? 0,
      listShare: sidebar ? SIDEBAR_LIST_SHARE : STACK_LIST_SHARE,
      shrinkToCards: sidebar,
    })
    : { bodyHeight: avail, previewRows: opts.rows - topRows };
  const previewShown = stacked
    ? wanted && opts.total > 0 && previewRows > 0
    : previewWidth > 0;
  const view = visibleWindow(
    opts.total,
    opts.selected,
    bodyHeight,
    opts.prevOffset,
  );
  return {
    stacked,
    listWidth,
    previewWidth,
    topRows,
    bodyHeight,
    previewRows,
    previewShown,
    view,
  };
}

export const MOUSE_LEFT = 0;
export const MOUSE_RIGHT = 2;
export const MOUSE_WHEEL_UP = 64;
export const MOUSE_WHEEL_DOWN = 65;

export interface MouseReport {
  button: number;
  x: number;
  y: number;
  press: boolean;
}

// An SGR (1006) report as useInput hands it over: Ink strips the leading ESC.
// Coordinates on the wire are 1-based.
const SGR_MOUSE_RE = /^\[<(\d+);(\d+);(\d+)([Mm])$/;

export function parseMouse(input: string): MouseReport | null {
  const m = SGR_MOUSE_RE.exec(input);
  if (!m) return null;
  return {
    button: Number(m[1]),
    x: Number(m[2]) - 1,
    y: Number(m[3]) - 1,
    press: m[4] === "M",
  };
}

// Whether (x, y) is over the list rather than the preview, the Usage card or
// the hint bar. A stacked list spans the full width, so x alone cannot tell.
export function inListArea(
  geometry: ListGeometry,
  point: { x: number; y: number },
): boolean {
  return point.x >= 0 && point.x < geometry.listWidth &&
    point.y < geometry.topRows + geometry.bodyHeight;
}

// Index into derivedRows of the card under (x, y), or null for the preview,
// the scroll indicators, and the hint bar.
export function cardIndexAt(
  geometry: ListGeometry,
  point: { x: number; y: number },
): number | null {
  const { topRows, view } = geometry;
  if (!inListArea(geometry, point)) return null;
  const r = point.y - topRows - (view.scrolling ? 1 : 0);
  if (r < 0) return null;
  const i = Math.floor(r / CARD_ROWS);
  if (i >= view.count) return null;
  return view.offset + i;
}

// Index `n` moves to: the first unlabeled waiting row after `from`, wrapping
// past the end. `from` itself when no row qualifies, so the key is a no-op
// then. Labeled rows are skipped as `w` and the auto-cycle skip them.
export function nextWaitingIndex(rows: PaneRow[], from: number): number {
  for (let d = 1; d <= rows.length; d++) {
    const i = (from + d) % rows.length;
    if (rows[i].status === "waiting" && rows[i].userLabel === "") return i;
  }
  return from;
}

// Index the auto-cycle (`a`) moves to: the next unlabeled row after `from`,
// wrapping; `from` itself when no other row qualifies. Labels are skipped
// rather than unchanged screens because a label is the user's own "not now",
// so a row that never comes round has a reason they can see.
export function nextCycleIndex(rows: PaneRow[], from: number): number {
  for (let d = 1; d < rows.length; d++) {
    const i = (from + d) % rows.length;
    if (rows[i].userLabel === "") return i;
  }
  return from;
}

// An `m`/`M` write tmux has not acknowledged yet, with the session the label
// was written for.
export interface PendingLabel {
  label: UserLabel;
  sessionId: string;
}

// The label a row shows once this process's pending write for it lands.
export function labelWithPending(
  row: PaneRow,
  pending: PendingLabel | undefined,
): UserLabel {
  return pending?.sessionId === row.sessionId ? pending.label : row.userLabel;
}

// A tick's rows with the pending labels kept on screen until tmux returns
// them. A guard ends when tmux has the label, or when the pane runs another
// session: parseRow drops a label written for a closed session, so waiting
// for tmux to return it would keep it on screen for good. Deletes the ended
// guards from `pending`.
export function mergePendingLabels(
  rows: PaneRow[],
  pending: Map<string, PendingLabel>,
): PaneRow[] {
  if (pending.size === 0) return rows;
  return rows.map((row) => {
    const want = pending.get(row.paneId);
    if (want === undefined) return row;
    if (
      row.startup || want.sessionId !== row.sessionId ||
      row.userLabel === want.label
    ) {
      pending.delete(row.paneId);
      return row;
    }
    return { ...row, userLabel: want.label };
  });
}

// The last auto-cycle move: when, and the pane it moved away from.
export interface AutoMove {
  at: number;
  from: string;
}

// The row Enter jumps to. Within AUTO_ENTER_GRACE_MS of an auto-cycle move it
// is the row the move left, as long as that is still listed.
export function enterTarget(
  rows: PaneRow[],
  index: number,
  move: AutoMove | null,
  now: number,
): PaneRow | null {
  if (move && now - move.at < AUTO_ENTER_GRACE_MS) {
    const left = rows.find((r) => r.paneId === move.from);
    if (left) return left;
  }
  return rows[index] ?? null;
}

// What `w` keeps: waiting or idle agents nobody has labeled. `kept` holds the
// panes labeled while the filter is on; dropping them at once would move the
// selection, and a second `m` meant for the same row would label its neighbour.
export function matchesWaitFilter(
  row: PaneRow,
  kept: ReadonlySet<string>,
): boolean {
  return (row.status === "waiting" || row.status === "idle") &&
    (row.userLabel === "" || kept.has(row.paneId));
}

// One stdin read can carry several keypresses, as keys typed while the popup
// starts do: Ink splits off escape sequences but hands a run of printable
// characters over whole. Only a run made entirely of keys splits, so a terminal
// reply parseMouse does not claim stays whole (`[0n`, whose `n` would jump).
// `m`/`M` stay out: a short paste would write an agent's label, where `p` only
// flips the popup's own preview choice. `\n` is Enter typed before raw mode.
export function isKeyBurst(input: string): boolean {
  return /^[jknqfpaw\r\n]{2,8}$/.test(input);
}

// Where the selection moves to, given where it is now. Ink runs every event
// from one stdin read in a single synchronous loop, before React re-renders,
// so App resolves each one against what the previous one left.
export type SelectionResolver = (cur: number, rows: PaneRow[]) => number;

export function wrapStep(step: number): SelectionResolver {
  return (cur, rows) => (cur + step + rows.length) % rows.length;
}

// A character peeled out of a burst carries no modifier state of its own.
export const NO_MODIFIERS = {
  escape: false,
  return: false,
  upArrow: false,
  downArrow: false,
  leftArrow: false,
  rightArrow: false,
} as const;

// Wheel events clamp where j/k wrap: one trackpad fling delivers a burst, and
// wrapping would spin the selection around.
export function clampStep(step: number): SelectionResolver {
  return (cur, rows) => Math.min(rows.length - 1, Math.max(0, cur + step));
}

// ---- tmux I/O (impure) ----

async function tmuxRun(
  args: string[],
): Promise<{ stdout: string; stderr: string; code: number }> {
  const { code, stdout, stderr } = await run("tmux", args);
  if (code !== 0) {
    const errText = stderr.trim();
    if (errText) console.error(`tmux ${args[0]} failed: ${errText}`);
  }
  return { stdout, stderr, code };
}

// `code` is null for a child that died by a signal, the timeout included.
// Rejects when the child cannot be started, which includes a `cwd` that does
// not exist.
function capture(
  cmd: string,
  args: string[],
  opts: { cwd?: string; timeout?: number } = {},
): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      timeout: opts.timeout,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const out: Buffer[] = [];
    child.stdout!.on("data", (chunk: Buffer) => out.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout: Buffer.concat(out).toString("utf8") });
    });
  });
}

// Resolve the current git branch for cwd. Returns "" when cwd is not a git
// repo or git fails — callers fall back to the "·" placeholder.
async function readHeadBranch(gitDir: string): Promise<string> {
  if (!gitDir) return "";
  try {
    return branchFromHead(await readFile(`${gitDir}/HEAD`, "utf8"));
  } catch {
    return "";
  }
}

// A directory's toplevel, git dir and common dir are resolved once and kept,
// because the lookup is a process and fetchPanes runs on every tick. A
// sidebar lives long enough to see a `git init`, a clone or a
// removed `.git`, so entering the free screen forgets them (forgetGitLookups).
// The branch is not among them: a checkout inside the pane moves it, so HEAD is
// read every tick — a file read, not a process.
const gitLocationCache = new Map<string, GitLocation>();

// Falls back to the directory's basename when git has nothing to say (not a
// repository, a bare repository, or a cwd that no longer exists), so the
// column still names the directory.
async function gitLocation(dir: string): Promise<GitLocation> {
  const cached = gitLocationCache.get(dir);
  if (cached) return cached;
  let location: GitLocation | null = null;
  try {
    const { code, stdout } = await capture("git", [
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-dir",
      "--git-common-dir",
    ], { cwd: dir });
    if (code === 0) {
      location = parseGitLocation(stdout);
    }
  } catch {
    // spawn fails with ENOENT when cwd does not exist.
  }
  const resolved = location ??
    { repo: basename(dir), worktree: "", gitDir: "", commonDir: "" };
  gitLocationCache.set(dir, resolved);
  return resolved;
}

// Allowed shape for a session id when used as a filesystem path segment.
// Imported from pane-shared.ts so the writer (selfHealOps) and reader
// (Agentower) share one regex — defense-in-depth against `sessionId =
// "../something"` directory traversal at every consumer.
import { SESSION_ID_RE } from "../shared/pane-shared.ts";

// Read `~/.claude/tasks/<sessionId>/*.json` and aggregate completed/total counts.
// Returns null when the dir is missing, empty, or every file fails to parse —
// in which case Agentower simply omits the task-progress segment. No cache:
// dir-mtime cache is unsafe because an in-place status flip on an existing
// task file does not bump dir mtime. Empirical task counts are ≤ ~13 per
// session so the 1s tick budget is unaffected.
export async function readTaskProgress(
  sessionId: string,
): Promise<TaskProgress | null> {
  if (!SESSION_ID_RE.test(sessionId)) return null;
  const home = process.env.HOME;
  if (!home) return null;
  const dir = `${home}/.claude/tasks/${sessionId}`;
  let done = 0;
  let total = 0;
  try {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (!e.isFile() || !e.name.endsWith(".json")) continue;
      try {
        const raw: unknown = JSON.parse(
          await readFile(`${dir}/${e.name}`, "utf8"),
        );
        if (
          raw !== null && typeof raw === "object" && "status" in raw &&
          typeof (raw as { status: unknown }).status === "string"
        ) {
          total++;
          if ((raw as { status: string }).status === "completed") done++;
        }
      } catch {
        // skip malformed — tolerates a file caught mid-write
      }
    }
  } catch {
    return null; // dir missing
  }
  return total === 0 ? null : { done, total };
}

export async function readTaskProgressForRow(
  row: PaneRow,
): Promise<TaskProgress | null> {
  if (row.startup) return null;
  if (row.agent === "claude") {
    return await readTaskProgress(row.sessionId);
  }
  return null;
}

// Per-agent live-pane allowlist + isLivePaneCommand live in pane_row.ts so
// non-TUI tooling (agentower-doctor, tests) can share the SSOT without React/Ink.
// The matcher is intentionally exact-match against tmux's `pane_current_command`
// (kernel p_comm basename, ≤15 bytes on macOS) — distinct from
// agentower-doctor.ts:detectAgentCommand which scans full `ps -o command` substrings.

// Free windows are resolved only on request: each costs a git lookup, and the
// popup's startup pays for nothing the first frame does not show.
// `tmuxError` is what a failed `list-panes` printed (no server running, a
// socket that cannot be reached), null when the list was read: no rows then
// means no agent panes, which a failed read has not established.
async function fetchPanes(
  withFree: boolean,
): Promise<
  { rows: PaneRow[]; free: FreeWindow[] | null; tmuxError: string | null }
> {
  const { stdout, stderr, code } = await tmuxRun([
    "list-panes",
    "-a",
    "-F",
    PANE_SNAPSHOT_FORMAT,
  ]);
  if (code !== 0) {
    return {
      rows: [],
      free: withFree ? [] : null,
      tmuxError: stderr.trim() || `tmux list-panes exited ${code}`,
    };
  }
  const snapshots = stdout.split("\n").flatMap((line) => {
    const snapshot = parsePaneSnapshot(line);
    return snapshot ? [snapshot] : [];
  });
  let procs = parseProcesses("");
  if (snapshots.some(isStartupCodex)) {
    try {
      const result = await capture("ps", ["-A", "-o", "pid=,ppid=,comm="], {
        timeout: 500,
      });
      if (result.code === 0) {
        procs = parseProcesses(result.stdout);
      }
    } catch {
      // An unavailable process snapshot cannot establish ownership of an unregistered pane.
    }
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const rows = selectPaneRows(snapshots, procs).map((row) =>
    expireBackground(row, nowSec)
  );
  const free = withFree
    ? selectFreeWindows(snapshots, rows, process.env.TMUX_PANE ?? null)
    : null;
  // Resolve the repository location and fill in a missing worktreeBranch from
  // each row's directory, in parallel.
  const locate = async (row: PaneRow): Promise<boolean> => {
    const source = paneDir(row);
    if (!source) return false;
    const location = await gitLocation(source);
    row.repoName = location.repo;
    row.worktreeName = location.worktree;
    row.worktreeBranch = row.worktreeBranch ||
      await readHeadBranch(location.gitDir);
    const remote = await githubRemote(location.commonDir);
    row.repoSlug = remote.slug;
    row.issueSlug = remote.issueSlug;
    row.defaultBranch = remote.defaultBranch;
    return location.gitDir !== "";
  };
  await Promise.all([
    ...rows.map(locate),
    ...(free ?? []).map(async (entry) => {
      entry.inRepo = await locate(entry.row);
    }),
  ]);
  return { rows, free, tmuxError: null };
}

// The remote a checkout pushes to is read from files rather than through git,
// once per repository until forgetGitLookups, because it sits on the tick and
// git would read the repository's own config to answer.
interface GithubRemote {
  slug: string;
  issueSlug: string;
  defaultBranch: string;
}

const githubRemoteCache = new Map<string, GithubRemote>();

// `f` into the free screen is the documented re-read: it starts the git
// lookups over, so a long-running sidebar catches up there.
function forgetGitLookups(): void {
  gitLocationCache.clear();
  githubRemoteCache.clear();
}

async function githubRemote(commonDir: string): Promise<GithubRemote> {
  if (!commonDir) return { slug: "", issueSlug: "", defaultBranch: "" };
  const cached = githubRemoteCache.get(commonDir);
  if (cached) return cached;
  const read = (path: string) => readFile(path, "utf8").catch(() => "");
  const [config, originHead] = await Promise.all([
    read(`${commonDir}/config`),
    read(`${commonDir}/refs/remotes/origin/HEAD`),
  ]);
  const remote = {
    slug: githubSlugFromConfig(config),
    issueSlug: issueSlugFromConfig(config),
    defaultBranch: defaultBranchFromOriginHead(originHead),
  };
  githubRemoteCache.set(commonDir, remote);
  return remote;
}

// ---- Pull requests (pr_status.ts) ----

function prCacheDir(): string | null {
  const home = process.env.HOME;
  return home ? `${home}/.cache/agentower` : null;
}

export async function readPrCache(): Promise<PrCache | null> {
  const dir = prCacheDir();
  if (!dir) return null;
  try {
    return parsePrCache(await readFile(`${dir}/pr-status.json`, "utf8"));
  } catch {
    return null;
  }
}

// Every row gets its PR, and an idle one with a PR in trouble waits.
export function withPrs(rows: PaneRow[], cache: PrCache | null): PaneRow[] {
  if (!cache) return rows;
  return rows.map((row) =>
    row.startup
      ? row
      : withPrAttention({ ...row, pr: resolveRowPr(row, cache) })
  );
}

// Detached, so a popup closed before `gh` answers still leaves the answer in
// the cache for the next one. A compiled binary runs itself; the source entry
// is run through the same Bun with the shebang's flags.
function spawnPrFetch(): void {
  const script = process.argv[1] ?? "";
  const args = script.startsWith("/$bunfs/") ? ["--fetch-prs"] : [
    "--no-env-file",
    "--no-install",
    "--config=/dev/null",
    script,
    "--fetch-prs",
  ];
  try {
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: "ignore",
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    // the next due tick tries again
  }
}

async function writeAtomic(path: string, text: string): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, text);
  await rename(tmp, path);
}

// One fetch at a time across every Agentower process. A lock older than a
// minute belongs to a fetch that died and is taken over, and so does one more
// than a second ahead of the clock: it was left before the clock was set back,
// and would otherwise hold every fetch off until the clock caught up.
async function takeLock(path: string): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await (await open(path, "wx")).close();
      return true;
    } catch {
      try {
        const age = Date.now() - (await stat(path)).mtimeMs;
        if (age > -1000 && age < 60_000) return false;
        await rm(path, { force: true });
      } catch {
        // removed by its owner in the meantime: try again
      }
    }
  }
  return false;
}

async function findTranscript(
  home: string,
  sessionId: string,
): Promise<string> {
  const root = `${home}/.claude/projects`;
  let dirs: string[] = [];
  try {
    dirs = await readdir(root);
  } catch {
    return "";
  }
  for (const dir of dirs) {
    const path = `${root}/${dir}/${sessionId}.jsonl`;
    try {
      if ((await stat(path)).isFile()) return path;
    } catch {
      // not in this project
    }
  }
  return "";
}

// Reads each live Claude session's transcript from where the last fetch left
// off, and forgets sessions no pane shows any more.
async function updateSessionLinks(
  home: string,
  rows: PaneRow[],
  state: LinkState,
): Promise<Record<string, string[]>> {
  const next: LinkState["sessions"] = {};
  for (const row of rows) {
    if (row.agent !== "claude" || !SESSION_ID_RE.test(row.sessionId)) continue;
    const sid = row.sessionId;
    const prev = state.sessions[sid];
    const path = prev?.path || await findTranscript(home, sid);
    if (!path) continue;
    let size: number;
    try {
      size = (await stat(path)).size;
    } catch {
      continue;
    }
    const resume = prev && prev.path === path && prev.offset <= size;
    let pos = resume ? prev.offset : 0;
    const links = resume ? [...prev.links] : [];
    if (pos < size) {
      const fh = await open(path, "r");
      try {
        let chunkSize = 8 * 1024 * 1024;
        while (pos < size) {
          const len = Math.min(chunkSize, size - pos);
          const buf = Buffer.alloc(len);
          const { bytesRead } = await fh.read(buf, 0, len, pos);
          const scanned = scanLinks(buf.subarray(0, bytesRead));
          if (scanned.consumed === 0) {
            if (pos + len >= size) break;
            chunkSize *= 2;
            continue;
          }
          for (const l of scanned.links) if (!links.includes(l)) links.push(l);
          pos += scanned.consumed;
        }
      } finally {
        await fh.close();
      }
    }
    next[sid] = { path, offset: pos, links };
  }
  state.sessions = next;
  return Object.fromEntries(
    Object.entries(next).map(([sid, e]) => [`claude/${sid}`, e.links]),
  );
}

function fetchTargets(
  rows: PaneRow[],
  sessionLinks: Record<string, string[]>,
): FetchTargets {
  const branches = new Map<string, { repo: string; branch: string }>();
  for (const row of rows) {
    const branch = row.worktreeBranch;
    if (!row.repoSlug || !branch || branch === row.defaultBranch) continue;
    branches.set(`${row.repoSlug}:${branch}`, { repo: row.repoSlug, branch });
  }
  const numbers = new Map<string, { repo: string; number: number }>();
  for (const key of Object.values(sessionLinks).flat()) {
    const m = /^(.+)#(\d+)$/.exec(key);
    if (m) numbers.set(key, { repo: m[1], number: Number(m[2]) });
  }
  return { branches: [...branches.values()], numbers: [...numbers.values()] };
}

// `agentower --fetch-prs`: one GitHub query for every pane's PRs, written to
// the cache the open Agentower processes read. A fetch that could not read
// tmux or GitHub keeps the last good result and only moves attemptedAtSec.
export async function runPrFetch(): Promise<number> {
  const home = process.env.HOME;
  const dir = prCacheDir();
  if (!home || !dir) return 1;
  await mkdir(dir, { recursive: true });
  const lock = `${dir}/pr-fetch.lock`;
  if (!await takeLock(lock)) return 0;
  try {
    const cachePath = `${dir}/pr-status.json`;
    const linksPath = `${dir}/pr-links.json`;
    const readPrev = async () =>
      parsePrCache(await readFile(cachePath, "utf8").catch(() => ""));
    const keepLast = async (nowSec: number) => {
      const prev = await readPrev() ?? emptyPrCache();
      await writeAtomic(
        cachePath,
        JSON.stringify({ ...prev, attemptedAtSec: nowSec }),
      );
      return 1;
    };
    const { rows, tmuxError } = await fetchPanes(false);
    // Before the transcripts too: with no rows, every session's read offset
    // would be forgotten.
    if (tmuxError !== null) {
      return await keepLast(Math.floor(Date.now() / 1000));
    }
    const state = parseLinkState(
      await readFile(linksPath, "utf8").catch(() => ""),
    );
    const sessionLinks = await updateSessionLinks(home, rows, state);
    await writeAtomic(linksPath, JSON.stringify(state));
    const targets = fetchTargets(rows, sessionLinks);
    const nowSec = Math.floor(Date.now() / 1000);
    if (targets.branches.length === 0 && targets.numbers.length === 0) {
      const empty = emptyPrCache();
      empty.fetchedAtSec = nowSec;
      empty.attemptedAtSec = nowSec;
      await writeAtomic(cachePath, JSON.stringify(empty));
      return 0;
    }
    const { query, args } = buildPrQuery(targets);
    let next: PrCache | null = null;
    try {
      const res = await capture("gh", [
        "api",
        "graphql",
        "-f",
        `query=${query}`,
        ...args,
      ], { timeout: 20_000 });
      const response = JSON.parse(res.stdout);
      // A non-zero exit with the answer's `errors` is a partial answer, which
      // prCacheFromResponse reads part by part; without them nothing tells
      // which part to trust.
      if (res.code === 0 || Array.isArray(response?.errors)) {
        next = prCacheFromResponse(response, {
          targets,
          sessionLinks,
          nowSec,
          prev: await readPrev(),
        });
      }
    } catch {
      // gh missing, timed out, or answered with no JSON
    }
    if (!next) return await keepLast(nowSec);
    await writeAtomic(cachePath, JSON.stringify(next));
    return next.fetchedAtSec === nowSec ? 0 : 1;
  } finally {
    await rm(lock, { force: true });
  }
}

// Anything but a clean exit is "unknown": a blank mark reads as "nothing left
// over here", which a failed or timed-out check has not established.
async function gitDirty(dir: string): Promise<DirtyState> {
  try {
    // The directory is whatever a pane happens to sit in, and this runs
    // without the user typing git there: core.fsmonitor in its config would
    // name a program to execute, and a bare repository embedded in a clone
    // would be picked up as the repository. Without --no-optional-locks,
    // status refreshes the index under index.lock and can fail a git command
    // the user is running there.
    const { code, stdout } = await capture("git", [
      "-c",
      "core.fsmonitor=false",
      "-c",
      "safe.bareRepository=explicit",
      "--no-optional-locks",
      "status",
      "--porcelain",
    ], { cwd: dir, timeout: 2000 });
    if (code !== 0) return "unknown";
    return stdout.length > 0 ? "dirty" : "clean";
  } catch {
    return "unknown";
  }
}

async function capturePane(paneId: string): Promise<string> {
  const { stdout } = await tmuxRun(["capture-pane", "-p", "-e", "-t", paneId]);
  return sanitizeAnsi(stdout);
}

// A popup takes every key before tmux's prefix table sees it, so the
// `prefix e` that opened Agentower has to be recognised here to close it.
// Only the Ctrl+letter form is supported; anything else disables the chord.
// C-h/i/j/m are excluded because Ink reports them as backspace/tab/enter/return
// without the ctrl flag.
export function parsePrefixKey(raw: string): string | null {
  return /^C-([a-gk-ln-z])$/.exec(raw.trim())?.[1] ?? null;
}

async function readPrefixKey(): Promise<string | null> {
  const { stdout } = await tmuxRun(["show-options", "-gv", "prefix"]);
  return parsePrefixKey(stdout);
}

// The popup's last `p`. A server option rather than a file under
// ~/.local/state: the choice only has to outlive the popup, not the server.
const PREVIEW_OPTION = "@agentower_preview";

export function parsePreviewOption(raw: string): boolean | null {
  const value = raw.trim();
  return value === "on" ? true : value === "off" ? false : null;
}

async function readPreviewOption(): Promise<boolean | null> {
  const { stdout } = await tmuxRun(["show-options", "-gqv", PREVIEW_OPTION]);
  return parsePreviewOption(stdout);
}

const CLIENT_PANE_FORMAT = "#{client_tty}\x1f#{pane_id}";

export function clientPaneOf(lines: string, tty: string): string | null {
  for (const line of lines.split("\n")) {
    const [clientTty, paneId] = line.split("\x1f");
    if (clientTty && paneId && clientTty === tty) return paneId;
  }
  return null;
}

// The pane of the tmux client beside the sidebar, named by its tty
// (AGENTOWER_CLIENT_TTY, set by wezterm.lua). The tty is matched in
// list-clients because `display-message -c` with a tty no client has answers
// for some other client.
async function readClientPane(tty: string | null): Promise<string | null> {
  if (!tty) return null;
  const { stdout } = await tmuxRun(["list-clients", "-F", CLIENT_PANE_FORMAT]);
  return clientPaneOf(stdout, tty);
}

// By pane id rather than `session:window.pane`: tmux accepts ':' and '.' in a
// session name, and a name with ':' cannot be split back out of that string —
// tmux itself fails to resolve it. Each command takes the window or session
// that contains the pane. A null client leaves switch-client to the client
// tmux resolves as the most recently active one. switch-client comes last in
// the one list: tmux drops the rest of a list once a command fails, and with
// no client attached switch-client fails while select-window still matters.
async function jumpTo(paneId: string, client: string | null): Promise<void> {
  await tmuxRun([
    "select-window",
    "-t",
    paneId,
    ";",
    "select-pane",
    "-t",
    paneId,
    ";",
    "switch-client",
    ...(client ? ["-c", client] : []),
    "-t",
    paneId,
  ]);
}

// Tells a WezTerm sidebar (wezterm.lua's user-var-changed) that a jump landed,
// so it hands focus back to the tmux pane beside it. The timestamp keeps a
// second jump to the same pane from repeating the previous value, which
// WezTerm may treat as no change.
function notifyJumped(paneId: string): void {
  const value = Buffer.from(`${paneId} ${Date.now()}`).toString("base64");
  process.stdout.write(`\x1b]1337;SetUserVar=agentower_jumped=${value}\x07`);
}

// Keep preview bounded so it never pushes the list column to zero width and
// never exceeds the popup height. Truncate each line to the column width and
// keep only the last `maxLines` lines. capture-pane ends every line with a
// newline, and splitting on it as-is yields one empty element past the pane's
// last row, which would take the bottom preview row and push the top one out.
// A bare `#123` is linked to `issueSlug` before the cut, so one cut at the
// edge still opens its own number.
export function clampPreview(
  text: string,
  maxCols: number,
  maxLines: number,
  issueSlug = "",
): string {
  const lines = text.replace(/\n$/, "").split("\n");
  const tail = lines.slice(Math.max(0, lines.length - maxLines));
  return tail.map((line) =>
    truncateAnsiLine(linkIssueRefs(line, issueSlug), maxCols)
  ).join("\n");
}

// Shown under the card title so the selected pane's full location is readable
// even where the list column truncates it.
function displayPath(path: string): string {
  const home = process.env.HOME;
  return home && (path === home || path.startsWith(home + "/"))
    ? "~" + path.slice(home.length)
    : path;
}

const MOUSE_REPORTING_ON = "\x1b[?1000h\x1b[?1006h";
const MOUSE_REPORTING_OFF = "\x1b[?1006l\x1b[?1000l";

interface InitialPreview {
  paneId: string;
  text: string;
}

// Once, for the first capture a popup shows, whichever way it arrived.
let previewReadyMarked = false;
// Only a Preview in the first frame may start from the startup capture: one
// mounted later by `p` would show the pane as it was when the popup opened.
// The first commit closes it (App).
let initialPreviewTaken = false;
function markPreviewReady(): void {
  if (previewReadyMarked) return;
  previewReadyMarked = true;
  trace("preview-ready");
}

function Preview(
  { row, width, height, footer, initial }: {
    row: PaneRow;
    width: number;
    height: number;
    footer?: UsageToken[];
    initial?: InitialPreview | null;
  },
) {
  const paneId = row.paneId;
  const issueSlug = row.issueSlug ?? "";
  // The card spends CARD_CHROME_COLS on border and padding, and three rows on
  // its top edge, bottom border, and the path line.
  const innerCols = Math.max(10, width - CARD_CHROME_COLS);
  const innerRows = Math.max(3, height - 3);
  const keepInitial = useRef(false);
  const [content, setContent] = useState<string | null>(() => {
    if (initialPreviewTaken || initial?.paneId !== paneId) return null;
    initialPreviewTaken = true;
    keepInitial.current = true;
    markPreviewReady();
    return clampPreview(initial.text, innerCols, innerRows, issueSlug);
  });
  useEffect(() => {
    // Reset content the moment the pane changes — without this, a stale capture
    // of the previous pane keeps rendering under the new card title until
    // the new capturePane resolves (~0–1 s).
    if (keepInitial.current) keepInitial.current = false;
    else setContent(null);
    let cancelled = false;
    let timerId: ReturnType<typeof setTimeout> | undefined;
    // Self-rescheduling setTimeout (not setInterval) guarantees at most one
    // in-flight capturePane per pane and prevents out-of-order completions
    // from overwriting fresher content.
    const tick = async () => {
      try {
        const text = await capturePane(paneId);
        if (!cancelled) {
          setContent(clampPreview(text, innerCols, innerRows, issueSlug));
          markPreviewReady();
        }
      } catch (e) {
        if (!cancelled) setContent(`(preview failed: ${String(e)})`);
      } finally {
        if (!cancelled) timerId = setTimeout(tick, TICK_INTERVAL_MS);
      }
    };
    tick();
    return () => {
      cancelled = true;
      if (timerId !== undefined) clearTimeout(timerId);
    };
  }, [paneId, width, height, issueSlug]);
  const { repo, worktree, branch } = locationParts(row);
  const title = [
    { text: repo, color: DOGRUN.fg },
    ...(worktree ? [{ text: `(${worktree})`, color: DOGRUN.fgDim }] : []),
    ...(branch
      ? [
        { text: " · ", color: DOGRUN.muted },
        { text: branch, color: DOGRUN.accent },
      ]
      : []),
  ];
  const path = displayPath(paneDir(row));
  return (
    <Card title={title} width={width} height={height} footer={footer}>
      <Text color={DOGRUN.fgDim}>
        {truncateToCells(path, Math.max(0, width - CARD_CHROME_COLS))}
      </Text>
      <Text>{content ?? "(loading...)"}</Text>
    </Card>
  );
}

// "popup" is the one-shot prefix+e picker. "sidebar" (--sidebar) runs in a
// 48-column WezTerm pane beside tmux, outside it, with its own row layout, and
// stays open after a jump, which moves the client beside it.
export type AgentowerMode = "popup" | "sidebar";

export function agentowerMode(args: string[]): AgentowerMode {
  return args.includes("--sidebar") ? "sidebar" : "popup";
}

function App({
  initialRows,
  initialTmuxError,
  initialSelectedPaneId,
  initialTaskProgress,
  initialUsages,
  prefixKey,
  mode,
  onSelect,
  initialPreviewOverride,
  onPreviewChange,
  clientTty,
  initialClientPane,
  initialPrCache,
  initialPreview,
  labelWrites,
}: {
  initialRows: PaneRow[];
  // fetchPanes' tmuxError for initialRows.
  initialTmuxError: string | null;
  initialSelectedPaneId: string;
  initialTaskProgress: Map<string, TaskProgress | null>;
  initialUsages: AgentUsage[];
  prefixKey: string | null;
  mode: AgentowerMode;
  onSelect: (row: PaneRow | null) => void;
  initialPreviewOverride: boolean | null;
  onPreviewChange?: (shown: boolean) => void;
  // null leaves the selection to the keys.
  clientTty: string | null;
  initialClientPane: string | null;
  initialPrCache: PrCache | null;
  // capture-pane of AGENTOWER_FROM_PANE, read with the startup reads.
  initialPreview: InitialPreview | null;
  // main() awaits it before the process exits, as it does `previewWrites`.
  labelWrites: { current: Promise<void> };
}) {
  const { exit } = useApp();
  const { stdout, write } = useStdout();
  // No dependency array: this runs after every commit, which is what the bench
  // counts to tell one repaint per tick from three.
  const commits = useRef(0);
  useEffect(() => {
    commits.current += 1;
    trace(commits.current === 1 ? "first-commit" : "tick-commit");
    initialPreviewTaken = true;
  });
  // useStdout() does not re-render on resize; subscribe to stdout's 'resize'
  // event so that totalCols/totalRows (and everything derived: listWidth,
  // previewWidth, bodyHeight, hint bar width) follow tmux popup / window resizes.
  const [size, setSize] = useState({
    columns: stdout?.columns ?? 120,
    rows: stdout?.rows ?? 30,
  });
  useEffect(() => {
    if (!stdout) return;
    let settle: ReturnType<typeof setTimeout> | undefined;
    const handler = () => {
      setSize({ columns: stdout.columns, rows: stdout.rows });
      clearTimeout(settle);
      settle = setTimeout(() => write(CLEAR_SCREEN), RESIZE_SETTLE_MS);
    };
    stdout.on("resize", handler);
    return () => {
      stdout.off("resize", handler);
      clearTimeout(settle);
    };
  }, [stdout, write]);
  // main() turns mouse reporting on before the first frame; this turns it
  // off. Written to the stream directly: useStdout().write erases and redraws
  // the whole frame around its payload, undoing incrementalRendering for bytes
  // that draw nothing.
  useEffect(() => {
    if (!stdout) return;
    return () => {
      stdout.write(MOUSE_REPORTING_OFF);
    };
  }, [stdout]);
  const [rows, setRows] = useState(initialRows);
  const [tmuxError, setTmuxError] = useState(initialTmuxError);
  const [summaries, setSummaries] = useState(new Map<string, string | null>());
  useEffect(() => {
    let cancelled = false;
    Promise.all(rows.map(async (row) =>
      [
        `${row.agent}/${row.sessionId}`,
        await readSessionSummary({
          homeDir: process.env.HOME ?? "",
          agent: row.agent,
          sessionId: row.sessionId,
        }),
      ] as const
    )).then((entries) => {
      if (cancelled) return;
      setSummaries((previous) => {
        const next = new Map(entries);
        return previous.size === next.size &&
            entries.every(([key, value]) => previous.get(key) === value)
          ? previous
          : next;
      });
    }).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [rows]);
  // Pending `m`/`M` writes the tmux SSOT has not yet acknowledged. The fetch
  // tick (≤ TICK_INTERVAL_MS) can race ahead of an in-flight tmuxRun and read
  // the stale label, reverting an optimistic update on screen. Keying by
  // paneId lets the merge below keep showing the user's intended value until
  // SSOT catches up. useRef (not useState) because mutations are always
  // paired with a setRows call that drives the re-render.
  const pendingLabelWrites = useRef<Map<string, PendingLabel>>(new Map());
  // Panes labeled since `w` last toggled; see matchesWaitFilter. A ref for the
  // same reason as pendingLabelWrites: writeUserLabel's setRows re-renders.
  const labeledInFilter = useRef<Set<string>>(new Set());
  // First visible pane of a scrolled list. Kept across renders so moving the
  // selection inside the window does not shift it.
  const listOffset = useRef(0);
  // Index the selection was drawn at, for when its pane is no longer listed.
  const lastIndex = useRef(0);
  const prefixPending = useRef(false);
  const prefixByte = prefixKey === null
    ? null
    : String.fromCharCode(prefixKey.charCodeAt(0) & 0x1f);
  const [taskProgressMap, setTaskProgressMap] = useState(initialTaskProgress);
  const [usages, setUsages] = useState(initialUsages);
  const [selectedPaneId, setSelectedPaneId] = useState(initialSelectedPaneId);
  const [clientPane, setClientPane] = useState(initialClientPane);
  // The client pane as last read, listed or not, and whether the agent rows
  // held it then. Following only a change of it, not the pane itself, is what
  // keeps a j/k from being pulled back on the next tick while the client stays
  // where it was. Against the pane last followed instead, a return through a
  // shell window or an agent restarted under the client was no change.
  const seenClient = useRef<{ pane: string | null; inRows: boolean }>({
    pane: null,
    inRows: false,
  });
  // A client pane that changed and is not listed yet (a shell window, hidden
  // by `w`), to follow once it is.
  const followTarget = useRef<string | null>(null);
  const [filterEnabled, setFilterEnabled] = useState(false);
  // Seconds until the next auto-cycle move, or null while `a` is off. Kept in
  // this process only, so every popup opens with the cycle stopped.
  const [autoRemaining, setAutoRemaining] = useState<number | null>(null);
  const autoCycle = autoRemaining !== null;
  const autoMove = useRef<AutoMove | null>(null);
  // Set at once rather than read from state: an interval callback that runs
  // between a stop and the commit that clears the interval must not move the
  // selection or turn the countdown back on.
  const autoOn = useRef(false);
  const stopAutoCycle = () => {
    autoOn.current = false;
    autoMove.current = null;
    setAutoRemaining(null);
  };
  // What `p` chose for the preview; null until then, leaving it to the
  // height. The popup starts from its last `p` (PREVIEW_OPTION); the
  // sidebar keeps its own for this process only.
  const [previewOverride, setPreviewOverride] = useState(
    initialPreviewOverride,
  );
  const [screen, setScreen] = useState<ListScreen>("agents");
  // The tick effect below never re-subscribes, so it reads the screen here.
  const screenRef = useRef<ListScreen>("agents");
  const [free, setFree] = useState<FreeWindow[]>([]);
  // Keyed by the window's directory; emptied on every entry to the free
  // screen, so the marks are as of that moment and `f` twice re-reads them.
  const [dirty, setDirty] = useState<Map<string, DirtyState>>(new Map());
  const dirtyEpoch = useRef(0);
  const freeLoading = useRef(false);
  const agentSelection = useRef(initialSelectedPaneId);
  const selectedRef = useRef(initialSelectedPaneId);
  selectedRef.current = selectedPaneId;
  // `now` re-reads Date.now() on every render; the periodic setRows below
  // triggers a re-render every TICK_INTERVAL_MS, so elapsed time advances
  // naturally without a dedicated tick state.
  const now = Math.floor(Date.now() / 1000);
  // The last cache read that parsed; a torn or missing read keeps it.
  const [prCache, setPrCache] = useState(initialPrCache);
  const prCacheRef = useRef(initialPrCache);
  const prSpawnedAt = useRef(0);
  const startPrFetchIfDue = (cache: PrCache | null) => {
    const nowMs = Date.now();
    // A negative distance is a clock set back since the last spawn.
    const sinceSpawn = nowMs - prSpawnedAt.current;
    if (sinceSpawn >= 0 && sinceSpawn < 60_000) return;
    if (!prFetchDue(cache, Math.floor(nowMs / 1000))) return;
    prSpawnedAt.current = nowMs;
    spawnPrFetch();
  };
  // After the first frame, so the popup never waits on the spawn.
  useEffect(() => {
    startPrFetchIfDue(prCacheRef.current);
  }, []);

  // A tick reads the client before its slow reads finish, so its answer can
  // be older than one a SIGURG read got since; the later-started read wins.
  const clientReads = useRef({ started: 0, applied: 0 });
  const applyClientPane = (read: number, pane: string | null) => {
    if (read < clientReads.current.applied) return;
    clientReads.current.applied = read;
    setClientPane(pane);
  };
  // `--next` / `--prev` (step.ts) send SIGURG once they have moved a client,
  // so the selection follows at once instead of at the next tick, to the pane
  // the step left in `step-last` (followers.ts) when it moved this client.
  useEffect(() => {
    if (!clientTty) return;
    const onStep = () => {
      const read = ++clientReads.current.started;
      const stepped = steppedPaneFor(clientTty);
      if (stepped) {
        applyClientPane(read, stepped);
        return;
      }
      readClientPane(clientTty)
        .then((pane) => applyClientPane(read, pane))
        .catch(() => {});
    };
    process.on("SIGURG", onStep);
    return () => {
      process.off("SIGURG", onStep);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let timerId: ReturnType<typeof setTimeout> | undefined;
    // Self-rescheduling setTimeout chain: at most one fetchPanes in-flight,
    // no out-of-order overwrite, and errors do not break the loop.
    const tick = async () => {
      const started = performance.now();
      const clientRead = ++clientReads.current.started;
      try {
        const { rows: r, free: nextFree, tmuxError } = await fetchPanes(
          screenRef.current === "free",
        );
        if (cancelled) return;
        const merged = mergePendingLabels(r, pendingLabelWrites.current);
        // Fetch task progress for every supported pane in parallel. Failures are
        // isolated (readTaskProgress swallows them) so one bad session dir does
        // not block the whole tick.
        const entries = await Promise.all(
          r.map(async (row) =>
            [row.paneId, await readTaskProgressForRow(row)] as const
          ),
        );
        // A rejected usage read leaves the previous footer standing instead of
        // blanking it, which would resize the preview column for one tick.
        const [nextUsages, nextClientPane, nextPrCache] = await Promise.all([
          readAllAgentUsage().catch(() => null),
          readClientPane(clientTty).catch(() => null),
          readPrCache(),
        ]);
        if (nextPrCache) prCacheRef.current = nextPrCache;
        startPrFetchIfDue(prCacheRef.current);
        // All of them together, after every read: each await between two sets
        // ends a commit, and a commit is a full frame (~8ms, render-us). Setting
        // the rows first would show them ~0.6ms sooner — the reads above —
        // at the price of that extra frame every second.
        if (!cancelled) {
          setRows(withPrs(merged, prCacheRef.current));
          setTmuxError(tmuxError);
          setPrCache(prCacheRef.current);
          if (nextFree) setFree(nextFree);
          setTaskProgressMap(new Map(entries));
          if (nextUsages) setUsages(nextUsages);
          // Read with no rows behind it, the client's pane would seem to come
          // back into the list on the next tick and pull a j/k back to it.
          applyClientPane(
            clientRead,
            tmuxError === null ? nextClientPane : null,
          );
        }
      } catch (e) {
        console.error("agentower: fetchPanes tick failed:", e);
      } finally {
        trace("tick-us", (performance.now() - started) * 1000);
        if (!cancelled) timerId = setTimeout(tick, TICK_INTERVAL_MS);
      }
    };
    timerId = setTimeout(tick, TICK_INTERVAL_MS);
    return () => {
      cancelled = true;
      if (timerId !== undefined) clearTimeout(timerId);
    };
  }, []);

  // Filter-on-demand: pressing `w` toggles filterEnabled. derivedRows is the
  // source of truth for everything visible (selection, navigation, layout).
  // Inline filter — N is small (≤20 panes typical), useMemo would add no value.
  const derivedRows = screen === "free"
    ? free.map((s: FreeWindow) => s.row)
    : filterEnabled
    ? rows.filter((r: PaneRow) => matchesWaitFilter(r, labeledInFilter.current))
    : rows;

  useEffect(() => {
    if (screen !== "free") return;
    const unchecked = [
      ...new Set<string>(
        free
          .filter((s: FreeWindow) => s.inRepo && !dirty.has(s.row.currentPath))
          .map((s: FreeWindow) => s.row.currentPath),
      ),
    ];
    if (unchecked.length === 0) return;
    const epoch = dirtyEpoch.current;
    setDirty((prev: Map<string, DirtyState>) => {
      const next = new Map(prev);
      for (const dir of unchecked) next.set(dir, "pending");
      return next;
    });
    for (const dir of unchecked) {
      gitDirty(dir).then((state) => {
        // An answer from an earlier visit must not fill the entry the
        // current visit is still waiting on.
        if (epoch !== dirtyEpoch.current) return;
        setDirty((prev: Map<string, DirtyState>) =>
          new Map(prev).set(dir, state)
        );
      });
    }
  }, [screen, free, dirty]);

  const toggleScreen = () => {
    if (screenRef.current === "free") {
      screenRef.current = "agents";
      setScreen("agents");
      setSelectedPaneId(agentSelection.current);
      return;
    }
    if (freeLoading.current) return;
    freeLoading.current = true;
    forgetGitLookups();
    // The switch waits for the rows and their locations so the list is drawn
    // once, complete. `rows` stays with the tick, which merges pending labels.
    fetchPanes(true)
      .then(({ free: next, tmuxError: error }) => {
        if (!next) return;
        setTmuxError(error);
        agentSelection.current = selectedRef.current;
        screenRef.current = "free";
        setScreen("free");
        setFree(next);
        dirtyEpoch.current += 1;
        setDirty(new Map());
        setSelectedPaneId(next[0]?.row.paneId ?? "");
      })
      .catch((e) => console.error("agentower: free windows failed:", e))
      .finally(() => {
        freeLoading.current = false;
      });
  };
  const foundIdx = derivedRows.findIndex((r: PaneRow) =>
    r.paneId === selectedPaneId
  );
  // A selected pane that leaves the list (closed, or hidden by the filter) hands
  // the selection to whatever now sits where it was, and the effect below makes
  // that row the selection. Leaving selectedPaneId on the missing pane instead
  // pulls the cursor back to it the moment it reappears, under a reader who may
  // be pressing Enter on the row they were shown.
  const index = foundIdx >= 0
    ? foundIdx
    : Math.max(0, Math.min(lastIndex.current, derivedRows.length - 1));
  lastIndex.current = index;
  const shownPaneId = derivedRows[index]?.paneId;
  useEffect(() => {
    if (shownPaneId !== undefined && shownPaneId !== selectedPaneId) {
      setSelectedPaneId(shownPaneId);
    }
  }, [shownPaneId, selectedPaneId]);
  // A failed or clientless read (null) is no observation, so a read that
  // fails once does not pull the selection back. Coming back into the agent
  // rows counts against `rows`, not the `w` view, so toggling `w` is no change.
  if (clientPane !== null) {
    const inRows = rows.some((r: PaneRow) => r.paneId === clientPane);
    const seen = seenClient.current;
    if (clientPane !== seen.pane || (inRows && !seen.inRows)) {
      followTarget.current = clientPane;
    }
    seenClient.current = { pane: clientPane, inRows };
  }
  const follow = followTarget.current;
  const followListed = follow !== null &&
    derivedRows.some((r: PaneRow) => r.paneId === follow);
  useEffect(() => {
    if (!followListed || follow === null) return;
    stopAutoCycle();
    followTarget.current = null;
    setSelectedPaneId(follow);
  }, [follow, followListed]);

  // The selection and the preview as the handlers of one stdin read left them.
  // Ink dispatches every event of a read before React re-renders, so `index`
  // and `previewOverride` are still this render's values for all of them: a
  // `j` then Enter would jump to the row `j` left, and `pp` would open twice.
  // Each render starts it over from state; each handler reads and writes it.
  const live = useRef({ index, previewOverride });
  live.current = { index, previewOverride };
  const selectIndex = (i: number) => {
    const row = derivedRows[i];
    if (!row) return;
    live.current.index = i;
    setSelectedPaneId(row.paneId);
  };
  const updateSelection = (next: SelectionResolver) => {
    if (derivedRows.length === 0) return;
    selectIndex(next(live.current.index, derivedRows));
  };
  const overridePreview = (shown: boolean) => {
    live.current.previewOverride = shown;
    setPreviewOverride(shown);
  };

  // Re-assigned every render so the interval below, which never re-subscribes,
  // advances from the rows and the selection on screen.
  const advanceAutoCycle = useRef(() => {});
  advanceAutoCycle.current = () => {
    const next = nextCycleIndex(derivedRows, index);
    if (next === index) return;
    autoMove.current = { at: Date.now(), from: derivedRows[index].paneId };
    selectIndex(next);
  };
  useEffect(() => {
    if (!autoCycle) return;
    let remaining = AUTO_CYCLE_SECONDS;
    const timerId = setInterval(() => {
      if (!autoOn.current) return;
      remaining -= 1;
      if (remaining <= 0) {
        advanceAutoCycle.current();
        remaining = AUTO_CYCLE_SECONDS;
      }
      setAutoRemaining(remaining);
    }, 1000);
    return () => clearInterval(timerId);
  }, [autoCycle]);

  const writeUserLabel = (
    paneId: string,
    label: UserLabel,
    sessionId: string,
  ) => {
    // Labels belong to agent sessions; a free window's pane has none to bind to.
    if (screenRef.current === "free") return;
    if (rows.find((row: PaneRow) => row.paneId === paneId)?.startup) return;
    // Optimistic local update + pending guard. The tick's merge keeps showing
    // `label` until tmux SSOT acknowledges it, so a fetchPanes that races
    // ahead of the in-flight tmuxRun cannot revert the visible value. The
    // .catch below only fires on a spawn-level failure (tmuxRun resolves on a
    // non-zero tmux exit, logging stderr); in that case the guard is dropped
    // so the next tick self-heals to the canonical (unchanged) tmux value.
    //
    // @pane_user_label_session records the session the label is bound to.
    // parseRow gates display on it matching the pane's current session, so a
    // new agent session (fresh @pane_session_id) drops the stale label
    // automatically. Both keys are written together; on label="" the session
    // value is irrelevant but writing it keeps the path uniform.
    const entry = { label, sessionId };
    pendingLabelWrites.current.set(paneId, entry);
    if (filterEnabled) labeledInFilter.current.add(paneId);
    setRows((prev: PaneRow[]) =>
      prev.map((r: PaneRow) =>
        r.paneId === paneId ? { ...r, userLabel: label } : r
      )
    );
    // Chained: two presses in one stdin read start their writes together, and
    // the first to land last would leave its label in tmux while the guard
    // keeps showing the second.
    const written = labelWrites.current.then(() =>
      Promise.all([
        tmuxRun(["set-option", "-p", "-t", paneId, "@pane_user_label", label]),
        tmuxRun([
          "set-option",
          "-p",
          "-t",
          paneId,
          "@pane_user_label_session",
          sessionId,
        ]),
      ])
    );
    labelWrites.current = written.then(() => {}, () => {});
    written.catch((e) => {
      console.error("agentower: writeUserLabel tmux write failed:", e);
      // Only drop our own guard — a later press may have superseded `label`,
      // in which case the newer pending write should remain in effect.
      if (pendingLabelWrites.current.get(paneId) === entry) {
        pendingLabelWrites.current.delete(paneId);
      }
    });
  };

  // The render, the mouse handler and `p` all read the frame from here, so a
  // click and a toggle act on the layout that is on screen.
  const sidebar = mode === "sidebar";
  const geometryNow = (override = previewOverride) =>
    listGeometry({
      columns: size.columns,
      rows: size.rows,
      total: derivedRows.length,
      selected: index,
      prevOffset: listOffset.current,
      usageRows: sidebar
        ? usageStackedCardRows(usages)
        : usageRowsFor(usages, size.columns),
      previewOverride: override,
      sidebar,
    });

  const handleMouse = (mouse: MouseReport) => {
    if (derivedRows.length === 0) return;
    const geometry = geometryNow();
    if (
      mouse.button === MOUSE_WHEEL_UP || mouse.button === MOUSE_WHEEL_DOWN
    ) {
      if (!inListArea(geometry, mouse)) return;
      stopAutoCycle();
      updateSelection(clampStep(mouse.button === MOUSE_WHEEL_UP ? -1 : 1));
      return;
    }
    const hit = cardIndexAt(geometry, mouse);
    if (hit === null) return;
    const target = derivedRows[hit];
    if (mouse.button === MOUSE_LEFT) {
      if (hit === live.current.index) {
        onSelect(target);
        if (mode === "popup") exit();
      } else {
        stopAutoCycle();
        selectIndex(hit);
      }
    } else if (mouse.button === MOUSE_RIGHT) {
      // A free window has no label to step, so the click would only move the
      // selection.
      if (screenRef.current === "free") return;
      selectIndex(hit);
      stepUserLabel(target, 1);
    }
  };

  // From the label the last press left rather than the row's: a second press in
  // the same stdin read would otherwise step from the same label again.
  const labelOf = (row: PaneRow) =>
    labelWithPending(row, pendingLabelWrites.current.get(row.paneId));
  const stepUserLabel = (target: PaneRow, step: 1 | -1) => {
    writeUserLabel(
      target.paneId,
      nextUserLabel(labelOf(target), step),
      target.sessionId,
    );
  };

  // Pick rather than a structural literal, so an Ink rename fails the build
  // here instead of silently never matching. Returns true when the rest of a
  // burst must not be acted on: Agentower is closing or changing screens.
  const dispatch = (
    input: string,
    key: Pick<
      Key,
      "escape" | "return" | "upArrow" | "downArrow" | "leftArrow" | "rightArrow"
    >,
  ): boolean => {
    // Escape closes only the popup: a stray press must not take down a
    // sidebar that is meant to stay on screen.
    if (input === "q" || (key.escape && mode === "popup")) {
      onSelect(null);
      exit();
      return true;
    }
    if (key.escape) return false;
    if (key.return || input === "\r" || input === "\n") {
      onSelect(
        enterTarget(
          derivedRows,
          live.current.index,
          autoMove.current,
          Date.now(),
        ),
      );
      if (mode !== "popup") return false;
      exit();
      return true;
    }
    if (key.upArrow || input === "k") {
      stopAutoCycle();
      updateSelection(wrapStep(-1));
    }
    if (key.downArrow || input === "j") {
      stopAutoCycle();
      updateSelection(wrapStep(1));
    }
    if (input === "f") {
      stopAutoCycle();
      toggleScreen();
      // The free screen arrives only after fetchPanes, so the keys after `f`
      // in this read would act on the agents it is leaving.
      return true;
    }
    if (input === "p") {
      if (derivedRows.length > 0) {
        const shown = !geometryNow(live.current.previewOverride).previewShown;
        if (!shown) stopAutoCycle();
        overridePreview(shown);
        onPreviewChange?.(shown);
      }
      return false;
    }
    // The keys below act on an agent's state, which a free window lacks.
    if (screenRef.current === "free") return false;
    if (input === "n") {
      stopAutoCycle();
      // With the labels earlier keys of this read wrote, which the rows of
      // this render do not hold yet.
      updateSelection((cur, rows) =>
        nextWaitingIndex(
          rows.map((row) => ({ ...row, userLabel: labelOf(row) })),
          cur,
        )
      );
      return false;
    }
    if (input === "a") {
      // The ref, not `autoCycle`, which stays this render's value for the
      // rest of the read.
      if (autoOn.current) {
        stopAutoCycle();
        return false;
      }
      // Not through onPreviewChange: the preview choice the popup keeps is
      // the one made with `p`, and `a` is forgotten with the popup.
      if (!geometryNow(live.current.previewOverride).previewShown) {
        overridePreview(true);
      }
      autoOn.current = true;
      setAutoRemaining(AUTO_CYCLE_SECONDS);
      return false;
    }
    if (input === "w") {
      labeledInFilter.current.clear();
      setFilterEnabled((v: boolean) => !v);
      return false;
    }
    if (input === "m" || key.rightArrow || key.leftArrow) {
      // Cycle the user-defined label on the currently selected pane.
      // writeUserLabel applies an optimistic local update + tmux write.
      const target = derivedRows[live.current.index];
      if (target) stepUserLabel(target, key.leftArrow ? -1 : 1);
      return false;
    }
    if (input === "M") {
      // Reset user label to none (counterpart to m's cycle).
      const target = derivedRows[live.current.index];
      if (target) writeUserLabel(target.paneId, "", target.sessionId);
      return false;
    }
    return false;
  };

  useInput((chunk, key) => {
    trace("input-received");
    const mouse = parseMouse(chunk);
    if (mouse) {
      if (mouse.press) handleMouse(mouse);
      return;
    }
    let input = chunk;
    // Keys that reach stdin in one read arrive as a single unsplit chunk
    // (`\x13e`), so the prefix byte is peeled off here rather than relying on
    // Ink to report it as its own Ctrl keypress.
    if (prefixByte !== null && chunk.length > 1 && chunk[0] === prefixByte) {
      prefixPending.current = true;
      input = chunk.slice(1);
    }
    if (prefixPending.current) {
      prefixPending.current = false;
      if (input === "e") {
        onSelect(null);
        exit();
        return;
      }
    } else if (key.ctrl && input === prefixKey) {
      prefixPending.current = true;
      return;
    }
    if (key.ctrl && input === "l") {
      write(CLEAR_SCREEN);
      return;
    }
    // Peeled input, not the raw chunk: the prefix byte is already off, and the
    // mouse check above has claimed the SGR reports, which reach useInput as
    // printable text (`[<0;12;3M`) once Ink strips their ESC.
    if (isKeyBurst(input)) {
      for (const ch of input) {
        if (dispatch(ch, NO_MODIFIERS)) return;
      }
      return;
    }
    dispatch(input, key);
  });

  const empty = emptyMessage({
    tmuxError,
    screen,
    agents: rows.length,
    shown: derivedRows.length,
  });
  const current = derivedRows[index];
  const totalCols = size.columns;
  // A frame exactly as tall as the terminal is fine, but one TALLER is not:
  // Ink falls back to clearing the whole terminal between frames once the
  // output overflows the viewport, which inside a tmux popup blanks and
  // repaints every cell on each tick. Ink clips output to the root box height,
  // so pinning the root to totalRows is what keeps overflow impossible.
  const totalRows = size.rows;
  const {
    stacked,
    listWidth,
    previewWidth,
    topRows,
    bodyHeight,
    previewRows,
    previewShown,
    view,
  } = geometryNow();
  // A stacked list with no preview under it only leaves rows for the Usage
  // card, which is too few for showUsageCard's preview minimum. The sidebar's
  // stacked card always fits its width, so only its height decides.
  const usageHeight = sidebar
    ? usageStackedCardRows(usages)
    : usageCardRows(usages.length);
  const usageVisible = previewWidth > 0 && previewRows > 0 &&
    (sidebar
      ? usageHeight > 0 &&
        previewRows - usageHeight >= (previewShown ? MIN_PREVIEW_CARD_ROWS : 0)
      : (stacked && !previewShown) ||
        showUsageCard(usages, previewWidth, previewRows));
  listOffset.current = view.offset;
  const previewHeight = previewRows - (usageVisible ? usageHeight : 0);
  // The empty message takes the whole body, so no row is drawn beside it: a
  // stale tmuxError next to rows a later read found would stack both past
  // bodyHeight, and Yoga would shrink them into each other.
  const listBody = (
    <Box flexDirection="column" height={bodyHeight} marginTop={topRows}>
      {empty && (
        <EmptyState
          message={empty}
          width={listWidth}
          height={bodyHeight}
        />
      )}
      {!empty && view.scrolling && (
        <Text color={DOGRUN.muted}>
          {view.above > 0 ? `  ↑ ${view.above} more` : " "}
        </Text>
      )}
      <Box flexDirection="column">
        {empty ? null : screen === "free"
          ? free
            .slice(view.offset, view.offset + view.count)
            .map((entry: FreeWindow, i: number) => (
              <FreeWindowLine
                key={entry.row.paneId}
                entry={entry}
                dirty={dirty.get(entry.row.currentPath)}
                now={now}
                selected={view.offset + i === index}
                listWidth={listWidth}
              />
            ))
          : derivedRows
            .slice(view.offset, view.offset + view.count)
            .map((row: PaneRow, i: number) => {
              const withSummary = {
                ...row,
                sessionSummary:
                  summaries.get(`${row.agent}/${row.sessionId}`) ?? undefined,
              };
              const selected = view.offset + i === index;
              return sidebar
                ? (
                  <SidebarRowLine
                    key={row.paneId}
                    row={withSummary}
                    selected={selected}
                    listWidth={listWidth}
                  />
                )
                : (
                  <PaneRowLine
                    key={row.paneId}
                    row={withSummary}
                    selected={selected}
                    taskProgress={taskProgressMap.get(row.paneId) ?? null}
                    listWidth={listWidth}
                  />
                );
            })}
      </Box>
      {!empty && view.scrolling && (
        <Text color={DOGRUN.muted}>
          {view.below > 0 ? `  ↓ ${view.below} more` : " "}
        </Text>
      )}
    </Box>
  );
  const hintBar = (
    <HintBar
      filterEnabled={filterEnabled}
      autoRemaining={screen === "agents" ? autoRemaining : null}
      screen={screen}
      empty={empty !== null}
      width={listWidth}
    />
  );
  const previewCard = previewShown ? current : undefined;
  // Preview's inner height floors at 3 rows, so a zero-row area must not draw
  // it at all or the card would push the frame past totalRows.
  const previewArea = previewWidth > 0 && previewRows > 0 &&
    (previewCard || usageVisible) && (
    <Box
      marginLeft={stacked ? 0 : PREVIEW_GUTTER}
      marginTop={stacked ? STACK_GUTTER : topRows}
      flexDirection="column"
      justifyContent="flex-end"
      height={previewRows}
    >
      {previewCard && (
        <Preview
          row={previewCard}
          initial={initialPreview}
          width={previewWidth}
          height={previewHeight}
          footer={screen === "agents"
            ? previewFooterTokens(previewCard, {
              now,
              stale: prCache !== null && prCacheStale(prCache, now),
              budget: previewWidth - CARD_CHROME_COLS - 2,
            })
            : undefined}
        />
      )}
      {usageVisible && (
        <UsageCard
          usages={usages}
          now={now}
          width={previewWidth}
          stacked={sidebar}
        />
      )}
    </Box>
  );

  if (stacked) {
    return (
      <Box flexDirection="column" width={totalCols} height={totalRows}>
        {listBody}
        {previewArea}
        {hintBar}
      </Box>
    );
  }
  return (
    <Box flexDirection="row" width={totalCols} height={totalRows}>
      <Box flexDirection="column" width={listWidth}>
        {listBody}
        {hintBar}
      </Box>
      {previewArea}
    </Box>
  );
}

// ---- Main ----

export async function main(): Promise<void> {
  const mode = agentowerMode(process.argv.slice(2));
  if (mode === "popup" && !process.env.TMUX) {
    console.error("agentower must run inside tmux");
    process.exit(2);
  }
  // Parallel with fetchPanes so the footer costs the popup no extra startup
  // latency — the whole reason Agentower is AOT-compiled in the first place.
  // The prefix chord exists to close a popup that swallows every key, so the
  // sidebar skips it.
  const clientTty = mode === "sidebar"
    ? process.env.AGENTOWER_CLIENT_TTY || null
    : null;
  if (clientTty) registerFollower();
  // tmux.conf bind-key e writes AGENTOWER_FROM_PANE to the session environment via
  // `set-environment` BEFORE display-popup runs; the popup process inherits the value at spawn.
  // The earlier `display-popup -e "VAR=#{pane_id}"` form was empirically observed to deliver
  // a stale pane id (off-by-one against the previous invocation's source pane) — see the
  // diagnostic samples captured in plan 20260429T1822-picker-cursor-from-pane-fix. Routing the
  // value through session env, set BEFORE display-popup, sidesteps that quirk.
  // Reserved TMUX_PANE is unsuitable: tmux overwrites it with the popup's own pane id at spawn.
  const fromPane = process.env.AGENTOWER_FROM_PANE ?? null;
  const [
    { rows: paneRows, tmuxError },
    usages,
    prefixKey,
    initialPreviewOverride,
    clientPane,
    prCache,
    fromPaneCapture,
  ] = await Promise.all([
    fetchPanes(false),
    readAllAgentUsage(),
    mode === "popup" ? readPrefixKey() : null,
    mode === "popup" ? readPreviewOption() : null,
    readClientPane(clientTty),
    readPrCache(),
    // The pane the popup usually opens on, so its preview is in the first
    // frame rather than one capture later; wasted when the preview is closed.
    mode === "popup" && fromPane
      ? capturePane(fromPane).catch(() => null)
      : null,
  ]);
  const rows = withPrs(paneRows, prCache);
  trace("io-done");
  const initialPreview = fromPane && fromPaneCapture !== null
    ? { paneId: fromPane, text: fromPaneCapture }
    : null;

  // The client a jump moves. bind-key e writes the pressing client's tty next
  // to AGENTOWER_FROM_PANE: tmux does not count keys typed into a popup as its
  // client's activity, so without -c a key typed into another window while the
  // popup is open sends that window's client instead. A sidebar started
  // without AGENTOWER_CLIENT_TTY names none.
  const jumpClient = mode === "popup"
    ? process.env.AGENTOWER_FROM_CLIENT || null
    : clientTty;
  const initialSelectedPaneId =
    [fromPane, clientPane].find((pane) =>
      pane && rows.some((r) => r.paneId === pane)
    ) ?? rows[0]?.paneId ?? "";

  // Needs `rows`, so it cannot join the Promise.all above. Without it the
  // progress segments appear a full tick after the popup opens and shift the
  // row layout under the cursor; the reads are a readDir per pane against a
  // directory that is usually absent.
  const initialTaskProgress = new Map(
    await Promise.all(
      rows.map(async (row) =>
        [row.paneId, await readTaskProgressForRow(row)] as const
      ),
    ),
  );

  const result: { value: PaneRow | null } = { value: null };
  // Chained so a second Enter cannot interleave its switch-client /
  // select-window / select-pane with the first jump's. tmuxRun resolves on a
  // failing tmux command, so the catch is only for a failed spawn, which must
  // not end a process that is meant to stay up.
  let jumps = Promise.resolve();
  const onSelect = mode === "popup"
    ? (r: PaneRow | null) => {
      trace("select");
      result.value = r;
    }
    : (r: PaneRow | null) => {
      if (!r) return;
      jumps = jumps.then(async () => {
        await jumpTo(r.paneId, jumpClient);
        notifyJumped(r.paneId);
      }).catch(() => {});
    };
  // Chained so the last `p` is the value left behind, and awaited at exit
  // like `jumps`, so an Escape right after `p` does not cut the write.
  let previewWrites = Promise.resolve();
  const labelWrites = { current: Promise.resolve() };
  const onPreviewChange = mode === "popup"
    ? (shown: boolean) => {
      previewWrites = previewWrites.then(async () => {
        await tmuxRun([
          "set-option",
          "-g",
          PREVIEW_OPTION,
          shown ? "on" : "off",
        ]);
      }).catch(() => {});
    }
    : undefined;
  // Before render rather than in an effect: with maxFps 1000 the first frame
  // is written during the commit, ahead of every effect, and a click on it
  // would go unreported. tmux forwards popup mouse events only while it is on.
  process.stdout.write(MOUSE_REPORTING_ON);
  const { waitUntilExit } = render(
    <App
      initialRows={rows}
      initialTmuxError={tmuxError}
      initialSelectedPaneId={initialSelectedPaneId}
      initialTaskProgress={initialTaskProgress}
      initialUsages={usages}
      prefixKey={prefixKey}
      mode={mode}
      onSelect={onSelect}
      initialPreviewOverride={initialPreviewOverride}
      onPreviewChange={onPreviewChange}
      clientTty={clientTty}
      initialClientPane={clientPane}
      initialPrCache={prCache}
      initialPreview={initialPreview}
      labelWrites={labelWrites}
    />,
    {
      // Opt-in per-line diffing. Ink's default renderer rewrites every line of
      // the frame whenever any part of it changes, so the static title bar was
      // being blanked and repainted on each 1s tick — inside a tmux popup that
      // reads as flicker along the top edge. With this on, lines whose content
      // is unchanged are never written, so tmux never marks them dirty.
      incrementalRendering: true,
      // Ink's default 30 fps holds a frame back up to 33 ms behind the one
      // before it, so a selection that moves right after a tick or a key
      // waited for it (sidebar follow 90 → 55 ms in the bench). Frames here
      // come from state changes, not animation, so nothing floods.
      maxFps: 1000,
      // Ink times its own render(rootNode), so this is the frame's real cost
      // rather than anything this file could measure from outside. Microseconds
      // because a sub-millisecond frame would round to zero.
      onRender: ({ renderTime }) => {
        if (!firstFrameMarked) {
          firstFrameMarked = true;
          trace("first-frame");
        }
        trace("render-us", renderTime * 1000);
      },
    },
  );
  await waitUntilExit();
  // agentower-main.ts exits the process as soon as main returns, which would
  // cut a jump started just before `q` between its tmux calls.
  await jumps;
  await previewWrites;
  await labelWrites.current;

  const picked = result.value;
  if (picked) {
    await jumpTo(picked.paneId, jumpClient);
    trace("jump-done");
  }
  if (mode === "popup") {
    await appendStartupLog(startupLogLine(STARTUP_LOG_MARKS, [
      `rows=${rows.length}`,
    ]));
  }
}

// `first-frame` is when Ink wrote the first frame; `first-commit` comes from
// a passive effect, which React runs later and a busy loop delays further.
let firstFrameMarked = false;

// Every popup's startup marks, one line each, so that an open that was slow
// once can be told apart afterwards: in the runtime (`entry-start`), the tmux
// reads (`io-done`), the first frame, or the preview. Written after the jump,
// so the jump never waits on it. Time before the process started (the
// popup's creation, the exec) is not in it.
const STARTUP_LOG_MARKS = [
  "entry-start",
  "raw-on",
  "io-done",
  "first-frame",
  "first-commit",
  "preview-ready",
  "select",
  "jump-done",
];
const STARTUP_LOG_MAX_BYTES = 256 * 1024;

async function appendStartupLog(line: string): Promise<void> {
  const home = process.env.HOME;
  if (!home) return;
  const path = `${home}/Library/Logs/agentower-startup.log`;
  try {
    const size = await stat(path).then((s) => s.size, () => 0);
    if (size > STARTUP_LOG_MAX_BYTES) await rename(path, `${path}.1`);
    await appendFile(path, line);
  } catch {
    // no Logs directory (the e2e sandbox HOME): the popup works without it
  }
}
