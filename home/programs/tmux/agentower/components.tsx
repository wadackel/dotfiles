// Pure-ish Ink view layer: PaneRowLine + the visual constants and the
// row-2 truncator it depends on. Extracted from agentower.tsx so the row
// renderer can be reasoned about independently of the App-level state
// machine (selection, filter, fetchPanes, useInput).
//
// Visual tokens (DOGRUN, ROW1_FIXED_OVERHEAD, TaskProgress) and the bottom
// key-hint bar live here too — agentower.tsx re-imports them so the App-level
// chrome (hint bar, filter chip, summary budget, task-progress shape) shares
// a single source.

import React from "react";
import { Box, Text } from "ink";

import {
  type FreeWindow,
  type PaneRow,
  STATUS_META,
  USER_LABEL_META,
} from "./pane_row.ts";
import { type PrInfo, prUrgency, type RowPr } from "./pr_status.ts";
import {
  basename,
  elapsedSource,
  fitLocation,
  formatElapsed,
  formatRemaining,
  formatRemainingRounded,
  freeCommandLabel,
  LOCATION_SEP,
  locationParts,
  parseSubagents,
  renderSubagentTree,
  repoLabel,
  summaryOf,
  toolSegmentText,
} from "./format_helpers.ts";
import { sliceToCells, stringCells, truncateToCells } from "./cell_width.ts";
import { osc8, pullUrl, truncateLinked } from "./issue_links.ts";
import {
  type AgentUsage,
  isUsageStale,
  isWindowExpired,
  type UsageWindow,
} from "../shared/agent-usage.ts";

// --- Shared types ---

export interface TaskProgress {
  done: number;
  total: number;
}

// --- Layout constants ---

// Marker(2) + status icon(1) + space(1) + status/label column. A
// status-dependent prefix would move every summary when a pane enters review.
export const ROW1_FIXED_OVERHEAD = 13;

// Width of the row-1 status/label text column (icon is rendered separately
// as a 2-cell <Text>: icon glyph + trailing space). Sized to fit the
// longest UserLabel short text — `feedback` (8 cells) — plus 1 cell of
// trailing gap before the task line.
export const STATUS_OR_LABEL_TEXT_WIDTH = 9;

// Row-2 segment (icon + body, colored together). Built in priority order; when
// the cumulative cell width exceeds budget, trim from the end (lowest priority
// first). `icon` and `body` stay separate so the renderer can emit the icon as
// its own <Text> sibling — Ink 5.2.1 silently clips the tail of a <Text> whose
// content is "<supplementary-plane icon> <body>" when a sibling Text follows,
// even with plenty of container slack (reproduced with ink_repro*.tsx).
export interface Row2Seg {
  key: string;
  icon: string;
  body: string;
  color: string;
}

const ROW2_SEP = " · ";

// Row-2 placeholder rendered when no segments are available (fresh session
// with no tool history / subagents / edits / tasks). Without this the row collapses to an indent-only blank line
// that reads as a bug or data-load failure.
const ROW2_EMPTY_TEXT = "(no activity)";

// Cell width = icon(1) + space(1) + body cells. Module-level so
// `truncateTopSegBody` can reference it without threading a parameter.
const SEG_PREFIX_CELLS = 2;

// Pre-truncate the top-priority row-2 segment when its cells exceed `budget`.
// Returns the new body string. For tool segments whose body ends with `)`
// (i.e. "Tool(subject)" with no error suffix), reserve 2 cells and append
// "…)" so the closing paren survives the cut — otherwise fall back to a plain
// cell-bounded slice (bare tool names, error suffixes, non-tool keys).
// Safe to call when the body already fits within the budget — returns the
// original body unchanged in that case so the paren-preservation branch
// cannot spuriously append "…)" when no truncation is needed.
export function truncateTopSegBody(seg: Row2Seg, budget: number): string {
  const maxBodyCells = Math.max(0, budget - SEG_PREFIX_CELLS);
  if (stringCells(seg.body) <= maxBodyCells) return seg.body;
  if (seg.key === "tool" && seg.body.endsWith(")") && maxBodyCells >= 3) {
    return truncateToCells(seg.body, maxBodyCells - 1) + ")";
  }
  return sliceToCells(seg.body, maxBodyCells);
}

// Row-2 segment icons (Nerd Font Material Design). Supplementary-plane code
// points; each renders as 1 cell in CaskaydiaCove Nerd Font Mono. Kept separate
// from body text in Row2Seg so the renderer can emit icon + body as two sibling
// <Text> nodes (see Row2Seg comment above for the Ink clip rationale).
const ROW2_ICONS = {
  tool: "󰒓", // nf-md-cog
  tree: "󱙺", // nf-md-graph-outline
  file: "󰈔", // nf-md-file-document-outline
  progress: "󰄱", // nf-md-checkbox-multiple-marked-outline
} as const;

// Row-2 right block: gap(2), then the context gauge(GAUGE_CELLS) and
// percent(5, " 100%"). The free-window rows keep an elapsed column of
// ELAPSED_CELLS.
const ELAPSED_CELLS = 3;
const GAUGE_CELLS = 8;
const PCT_CELLS = 5;
const ROW2_GAUGE_CELLS = 2 + GAUGE_CELLS + PCT_CELLS;

// Row-2 cells the location leaves for what follows it. Without them a long
// repo and branch on a narrow popup cut the tool down to nothing (S10, S15).
const ROW2_ACTIVITY_CELLS = 18;

// Box Drawing heavy/light horizontals: one cell in charCells and in tmux, and
// present in the primary font, so the gauge never falls back to a wide glyph.
const GAUGE_FILLED = "━";
const GAUGE_TRACK = "─";

// Lit cells for a percentage. A window that has been touched at all keeps one
// lit cell: plain rounding draws 1% and 0% identically, and "have I started
// spending this" is the first question a gauge exists to answer.
function gaugeFill(pct: number, cells = GAUGE_CELLS): number {
  return Math.min(
    cells,
    pct > 0 ? Math.max(1, Math.round(pct / 100 * cells)) : 0,
  );
}

// Powerline rounded segment endcaps (Nerd Font: nf-pl-left_soft_divider /
// nf-pl-right_soft_divider). PUA code points are emitted via \u{} escapes per
// CLAUDE.md's "Private Use Area glyphs at runtime" rule so the source file
// stays ASCII-only and grep-/diff-friendly. Each endcap renders as 1 cell in
// CaskaydiaCove Nerd Font Mono and inherits the foreground color of the Text
// node — matching that color to the adjacent badge backgroundColor produces
// the pill silhouette without a literal background fill on the endcap itself.
const PILL_LEFT = "\u{E0B6}";
const PILL_RIGHT = "\u{E0B4}";

// Dogrun-derived palette. See vim-dogrun
// (github.com/wadackel/vim-dogrun colors/dogrun.vim) — keys name the dogrun
// highlight role they derive from, not an abstract severity level.
export const DOGRUN = {
  fg: "#9ea3c0", // Normal — primary text / summary / repo label
  fgDim: "#757aa5", // StatusLine fg — row2 auxiliary segments
  fgChip: "#8085a6", // Delimiter / NormalFloat — chip text (between fgDim and fg)
  muted: "#545c8c", // Comment — separators / low-strength labels
  dim: "#4b4e6d", // StatusLineNC — preview border / target id / last tool
  bgChip: "#2a2c3f", // ColorColumn / CursorLine — chip fill (terminal-bg adjacent)
  // On the selection band the regular chip fill is darker than the band and
  // reads as a hole cut into it, so the chip steps one shade lighter there.
  bgChipOnBand: "#444a70",
  fgChipOnBand: "#a4a8c8",
  accent: "#929be5", // Function — branch / key name / selection bar
  band: "#33385a", // selected pane background — between CursorLine and Visual
  sandy: "#a8a384", // Type — current (running) tool segment
  warn: "#ac8b83", // Keyword — empty-state notice / token 50-75% threshold
  ok: "#6ba291", // token <50% threshold — desaturated from STATUS_META.running
  err: "#d68888", // token ≥75% threshold — desaturated from STATUS_META.error
} as const;

// Three tiers for a pane's context usage, shared by the popup row's gauge and
// the sidebar's preview footer so the two never disagree on a value's colour.
function contextPctColor(pct: number | null): string {
  if (pct === null) return DOGRUN.muted;
  return pct < 50 ? DOGRUN.ok : pct < 75 ? DOGRUN.warn : DOGRUN.err;
}

// --- Pull request mark ---

// nf-oct-git_pull_request / git_pull_request_draft / git_merge: one cell each
// in CaskaydiaCove Nerd Font Mono, which has no ✓ or ✗.
const PR_ICONS = {
  open: "\u{F407}",
  draft: "\u{F4DD}",
  merged: "\u{F419}",
} as const;
// vim-dogrun has no purple.
const PR_MERGED_COLOR = "#b871b8";

// One icon for the PR, coloured by its most urgent state; merged and draft are
// told apart by shape. What the trouble is shows as the wait reason.
export function prMark(pr: PrInfo): { icon: string; color: string } {
  if (pr.state === "MERGED") {
    return { icon: PR_ICONS.merged, color: PR_MERGED_COLOR };
  }
  const urgency = prUrgency(pr);
  const color = urgency === 3
    ? STATUS_META.error.color
    : urgency === 2
    ? DOGRUN.sandy
    : pr.draft
    ? DOGRUN.muted
    : DOGRUN.ok;
  return { icon: pr.draft ? PR_ICONS.draft : PR_ICONS.open, color };
}

// The list rows' PR: the icon, "#139" and "+2" for the other open PRs, in the
// key chips' neutral fill, so the icon is the only colour. A fill tinted by the
// CI state outshouted the task line. Each part is its own Text: a PUA glyph
// sharing a Text with what follows it trips the Ink clipping bug described at
// PaneRowLine.
function prPill(
  pr: RowPr,
  selected: boolean,
): { tokens: UsageToken[]; cells: number } {
  const mark = prMark(pr.primary);
  const fill = selected ? DOGRUN.bgChipOnBand : DOGRUN.bgChip;
  const text = selected ? DOGRUN.fgChipOnBand : DOGRUN.fgChip;
  const others = pr.others > 0 ? ` +${pr.others}` : "";
  const tokens: UsageToken[] = [
    { text: PILL_LEFT, color: fill },
    { text: " ", color: text, backgroundColor: fill },
    { text: mark.icon, color: mark.color, backgroundColor: fill },
    {
      text: ` #${pr.primary.number}${others} `,
      color: text,
      backgroundColor: fill,
      href: pullUrl(pr.primary.repo, pr.primary.number),
    },
    { text: PILL_RIGHT, color: fill },
  ];
  return {
    tokens,
    cells: tokens.reduce((n, t) => n + stringCells(t.text), 0),
  };
}

const PrPill: React.FC<{ tokens: UsageToken[] }> = ({ tokens }) => (
  <>
    {tokens.map((t, i) => (
      <Text key={i} color={t.color} backgroundColor={t.backgroundColor}>
        {tokenText(t)}
      </Text>
    ))}
  </>
);

// --- Row-1 display selector ---

// Pick the row-1 icon / text / color for a pane. When the pane carries a
// user-defined label (row.userLabel non-empty) the label's meta wins; the
// pane's automatic PaneStatus (run/wait/idle/err) is hidden in row-1 in
// that case. This helper is **row-1 only** — row-2 segments (lastTool,
// subagents, file, progress) and the elapsed column continue to derive from
// PaneStatus through format_helpers.ts.
//
// Returns the raw label text without padding; callers pad to
// STATUS_OR_LABEL_TEXT_WIDTH so the column aligns.
export function displayMeta(
  row: PaneRow,
): { color: string; icon: string; text: string } {
  if (row.userLabel) {
    const m = USER_LABEL_META[row.userLabel];
    return { color: m.color, icon: m.icon, text: m.short };
  }
  const m = STATUS_META[row.status];
  return { color: m.color, icon: m.icon, text: m.short };
}

// --- PaneRowLine ---

interface PaneRowLineProps {
  row: PaneRow;
  selected: boolean;
  taskProgress: TaskProgress | null;
  listWidth: number;
}

export const PaneRowLine: React.FC<PaneRowLineProps> = (
  {
    row,
    selected,
    taskProgress,
    listWidth,
  }: PaneRowLineProps,
) => {
  const display = displayMeta(row);
  const marker = selected ? "▌ " : "  ";
  const textPad = display.text.padEnd(STATUS_OR_LABEL_TEXT_WIDTH);
  const { repo, worktree, branch: branchName } = locationParts(row);
  const pr = row.pr ? prPill(row.pr, selected) : null;
  const budget = Math.max(0, listWidth - 2 - ROW2_GAUGE_CELLS);
  // Past the activity's reserve the location takes what it needs and the
  // activity is cut instead: the branch is what tells a row apart.
  const loc = fitLocation(
    repo,
    worktree,
    branchName,
    Math.max(
      0,
      budget - SEG_PREFIX_CELLS - ROW2_SEP.length - ROW2_ACTIVITY_CELLS,
    ),
  );
  const locationBody = loc.head + loc.suffix +
    (loc.branch ? LOCATION_SEP + loc.branch : "");
  const summary = summaryOf(row);
  // Truncate so CJK prompts (each char = 2 cells) do not wrap the row into a
  // third line — the previous 40 code-point cap was width-unaware.
  // truncateToCells short-circuits when the string already fits.
  const summaryBudget = Math.max(
    0,
    listWidth - ROW1_FIXED_OVERHEAD - (pr ? pr.cells + 2 : 0),
  );
  const renderedSummary = truncateLinked(
    summary,
    summaryBudget,
    row.issueSlug ?? "",
  );
  const subagents = parseSubagents(row.subagents);

  // Build row-2 segments in priority order (higher priority first). The
  // cumulative cell width is compared against `budget` and low-priority
  // segments are dropped from the tail if over. target sits in flexGrow-pushed
  // right slot outside this budget.
  const segs: Row2Seg[] = [];
  if (locationBody) {
    segs.push({
      key: "location",
      icon: " ",
      body: locationBody,
      color: DOGRUN.fgDim,
    });
  }
  if (row.waitReason && (row.status === "waiting" || row.status === "error")) {
    segs.push({
      key: "attention",
      icon: "!",
      body: row.waitReason,
      color: STATUS_META[row.status].color,
    });
  } else if (row.status === "running" && row.background) {
    segs.push({
      key: "background",
      icon: ROW2_ICONS.tool,
      body: `bg: ${row.background}`,
      color: DOGRUN.sandy,
    });
  } else if (row.currentTool) {
    segs.push({
      key: "tool",
      icon: ROW2_ICONS.tool,
      body: toolSegmentText(row),
      color: DOGRUN.sandy,
    });
  } else if (row.lastTool) {
    segs.push({
      key: "tool",
      icon: ROW2_ICONS.tool,
      body: toolSegmentText(row),
      color: DOGRUN.fgDim,
    });
  }
  if (subagents.length > 0) {
    segs.push({
      key: "tree",
      icon: ROW2_ICONS.tree,
      body: renderSubagentTree(subagents),
      color: DOGRUN.fgDim,
    });
  }
  if (row.lastEditFile) {
    segs.push({
      key: "file",
      icon: ROW2_ICONS.file,
      body: basename(row.lastEditFile),
      color: DOGRUN.fgDim,
    });
  }
  if (taskProgress) {
    segs.push({
      key: "progress",
      icon: ROW2_ICONS.progress,
      body: `${taskProgress.done}/${taskProgress.total}`,
      color: DOGRUN.fgDim,
    });
  }

  // The icons are 1-cell Nerd Font glyphs, so only the body needs measuring.
  // A code-point count is not enough: a CJK file or subagent name is twice as
  // wide as it is long, and nothing upstream bounds lastEditFile.
  const segCells = (s: Row2Seg): number =>
    SEG_PREFIX_CELLS + stringCells(s.body);

  if (segs.length === 0 || (segs.length === 1 && segs[0].key === "location")) {
    segs.push({
      key: "empty",
      icon: " ",
      body: ROW2_EMPTY_TEXT,
      color: DOGRUN.muted,
    });
  }
  if (segs.length > 1 && segs[0].key === "location") {
    segs[1] = {
      ...segs[1],
      body: truncateTopSegBody(
        segs[1],
        Math.max(0, budget - segCells(segs[0]) - ROW2_SEP.length),
      ),
    };
  }
  let totalCells = segs.length > 0 ? segCells(segs[0]) : 0;
  for (let i = 1; i < segs.length; i++) {
    totalCells += ROW2_SEP.length + segCells(segs[i]);
  }
  while (segs.length > 1 && totalCells > budget) {
    const dropped = segs.pop()!;
    totalCells -= ROW2_SEP.length + segCells(dropped);
  }
  // Top-priority segment survives the drop loop but may still exceed budget
  // when alone. Without this guard Ink would wrap the overflow onto the next
  // row, pushing following panes off-screen. truncateTopSegBody handles
  // code-point-safe truncation and preserves `)` for tool segments so the
  // "Tool(subject)" shape keeps its closing paren when width cuts in.
  if (segs.length > 0 && segCells(segs[0]) > budget) {
    segs[0] = { ...segs[0], body: truncateTopSegBody(segs[0], budget) };
  }

  // row.contextUsedPct is sourced from the @pane_context_used_pct tmux option
  // (written by statusline.sh, read via pane_row.ts's TMUX_FORMAT).
  const pct = row.contextUsedPct;
  const pctColor = contextPctColor(pct);
  const lit = pct === null ? 0 : gaugeFill(pct);

  return (
    <Box
      flexDirection="column"
      backgroundColor={selected ? DOGRUN.band : undefined}
    >
      {
        /* A blank row above and below makes each pane a four-row card; they
          are Text rather than paddingY so the selection marker runs down the
          whole card. */
      }
      <Text color={DOGRUN.accent}>{marker}</Text>
      {
        /* The icon and text are emitted as TWO sibling <Text> nodes (rather
          than concatenated as `icon + " "`) to dodge the Ink 5.2.1 supplementary-
          plane clipping bug — UserLabel icons live in the PUA, so the trailing
          space gets eaten if combined with the glyph inside one <Text>. Same
          idiom as the row-2 segments below. */
      }
      <Box>
        <Text color={DOGRUN.accent}>{marker}</Text>
        <Text color={display.color}>{display.icon}</Text>
        <Text color={display.color}>{" " + textPad}</Text>
        <Text color={DOGRUN.fg} bold={selected}>
          {renderedSummary}
        </Text>
        {pr
          ? (
            <>
              <Box flexGrow={1} />
              <Text>{"  "}</Text>
              <PrPill tokens={pr.tokens} />
            </>
          )
          : null}
      </Box>
      {
        /* Line 2: marker + priority-ordered segments + fixed right block.
          Each segment emits icon and body as TWO <Text> siblings; combining
          them into one <Text> triggers an Ink 5.2.1 flex-layout bug that eats
          the tail character when a sibling Text follows. */
      }
      <Box>
        <Text color={DOGRUN.accent}>{marker}</Text>
        {segs.length === 0
          ? <Text color={DOGRUN.muted}>{ROW2_EMPTY_TEXT}</Text>
          : segs.map((s, i) => (
            <React.Fragment key={s.key}>
              {i > 0 ? <Text color={DOGRUN.muted}>{ROW2_SEP}</Text> : null}
              <Text color={s.color}>{s.icon}</Text>
              <Text color={s.color}>{" " + s.body}</Text>
            </React.Fragment>
          ))}
        <Box flexGrow={1} />
        <Text>{"  "}</Text>
        {pct === null ? <Text>{" ".repeat(GAUGE_CELLS + PCT_CELLS)}</Text> : (
          <>
            <Text color={pctColor}>{GAUGE_FILLED.repeat(lit)}</Text>
            <Text color={DOGRUN.dim}>
              {GAUGE_TRACK.repeat(GAUGE_CELLS - lit)}
            </Text>
            <Text color={pctColor}>
              {`${pct}%`.padStart(PCT_CELLS)}
            </Text>
          </>
        )}
      </Box>
      <Text color={DOGRUN.accent}>{marker}</Text>
    </Box>
  );
};

// --- SidebarRowLine ---

// Marker (2) + status icon (1) + space (1): where both rows' text starts.
const SIDEBAR_ROW_INDENT = 4;

interface SidebarRowLineProps {
  row: PaneRow;
  selected: boolean;
  listWidth: number;
}

// The WezTerm sidebar's card: where (`repo(worktree) · branch`) with the PR
// on its right, as on PaneRowLine's row 1, then what (the task line), between
// the same blank rows as PaneRowLine's. The agent, state and context usage live on the
// preview's bottom edge instead. Both content rows leave the last cell free so
// text never touches the pane's edge.
export const SidebarRowLine: React.FC<SidebarRowLineProps> = (
  { row, selected, listWidth }: SidebarRowLineProps,
) => {
  const display = displayMeta(row);
  const marker = selected ? "▌ " : "  ";
  const { repo, worktree, branch } = locationParts(row);
  const pr = row.pr ? prPill(row.pr, selected) : null;
  const rightCells = pr ? pr.cells + 2 : 1;
  const loc = fitLocation(
    repo,
    worktree,
    branch,
    Math.max(0, listWidth - SIDEBAR_ROW_INDENT - rightCells),
  );
  const summary = truncateLinked(
    summaryOf(row),
    Math.max(0, listWidth - SIDEBAR_ROW_INDENT - 1),
    row.issueSlug ?? "",
  );
  return (
    <Box
      flexDirection="column"
      backgroundColor={selected ? DOGRUN.band : undefined}
    >
      <Text color={DOGRUN.accent}>{marker}</Text>
      <Box>
        <Text color={DOGRUN.accent}>{marker}</Text>
        <Text color={display.color}>{display.icon}</Text>
        <Text>{" "}</Text>
        <Text color={DOGRUN.fg}>{loc.head}</Text>
        {loc.suffix ? <Text color={DOGRUN.fgDim}>{loc.suffix}</Text> : null}
        {loc.branch
          ? (
            <>
              <Text color={DOGRUN.muted}>{LOCATION_SEP}</Text>
              <Text color={DOGRUN.accent}>{loc.branch}</Text>
            </>
          )
          : null}
        {pr
          ? (
            <>
              <Box flexGrow={1} />
              <Text>{" "}</Text>
              <PrPill tokens={pr.tokens} />
              <Text>{" "}</Text>
            </>
          )
          : null}
      </Box>
      <Box>
        <Text color={DOGRUN.accent}>{marker}</Text>
        <Text>{"  "}</Text>
        <Text color={DOGRUN.fg} bold={selected}>{summary}</Text>
      </Box>
      <Text color={DOGRUN.accent}>{marker}</Text>
    </Box>
  );
};

// --- FreeWindowLine ---

// "agents" lists the panes an agent runs in; "free" lists the tmux windows
// none runs in.
export type ListScreen = "agents" | "free";

// What `git status` said about a free window's directory. "pending" until the
// check returns; "unknown" when it failed or timed out, so that once the check
// is back a blank mark never stands for a tree nobody could read.
export type DirtyState = "pending" | "dirty" | "clean" | "unknown";

const DIRTY_MARK: Record<DirtyState, string> = {
  pending: " ",
  dirty: "±",
  clean: " ",
  unknown: "?",
};

// marker(2) + gap before the mark(1) + mark(1).
const FREE_ROW1_OVERHEAD = 4;

const FREE_ROW2_RIGHT_CELLS = 2 + ELAPSED_CELLS + 2;

interface FreeWindowLineProps {
  entry: FreeWindow;
  dirty: DirtyState | undefined;
  now: number;
  selected: boolean;
  listWidth: number;
}

// Same height as PaneRowLine, so listGeometry and the mouse hit-test serve
// both lists.
export const FreeWindowLine: React.FC<FreeWindowLineProps> = (
  { entry, dirty, now, selected, listWidth }: FreeWindowLineProps,
) => {
  const marker = selected ? "▌ " : "  ";
  const { repo, worktree, branch } = locationParts(entry.row);
  const budget = Math.max(0, listWidth - FREE_ROW1_OVERHEAD);
  const repoText = repoLabel(repo, worktree, budget);
  const repoCells = stringCells(repoText.head + repoText.suffix);
  const separator = " · ";
  const branchText = truncateToCells(
    branch,
    Math.max(0, budget - repoCells - separator.length),
  );
  const locationCells = repoCells +
    (branchText ? separator.length + stringCells(branchText) : 0);
  const command = truncateToCells(
    freeCommandLabel(entry.row.currentCommand, entry.otherCommands),
    Math.max(0, listWidth - 2 - FREE_ROW2_RIGHT_CELLS),
  );
  return (
    <Box
      flexDirection="column"
      backgroundColor={selected ? DOGRUN.band : undefined}
    >
      <Text color={DOGRUN.accent}>{marker}</Text>
      <Box>
        <Text color={DOGRUN.accent}>{marker}</Text>
        <Text color={DOGRUN.fg} bold={selected}>{repoText.head}</Text>
        {repoText.suffix
          ? <Text color={DOGRUN.fgDim}>{repoText.suffix}</Text>
          : null}
        {branchText
          ? (
            <>
              <Text color={DOGRUN.muted}>{separator}</Text>
              <Text color={DOGRUN.accent}>{branchText}</Text>
            </>
          )
          : null}
        <Text>{" ".repeat(Math.max(0, budget - locationCells) + 1)}</Text>
        <Text color={DOGRUN.warn}>{DIRTY_MARK[dirty ?? "clean"]}</Text>
      </Box>
      <Box>
        <Text color={DOGRUN.accent}>{marker}</Text>
        <Text color={DOGRUN.fgDim}>{command}</Text>
        <Box flexGrow={1} />
        <Text color={DOGRUN.fgDim}>
          {"  " +
            formatElapsed(entry.activitySec, now).padStart(ELAPSED_CELLS) +
            "  "}
        </Text>
      </Box>
      <Text color={DOGRUN.accent}>{marker}</Text>
    </Box>
  );
};

// --- Usage rows ---

export interface UsageToken {
  text: string;
  color: string;
  backgroundColor?: string;
  // Drawn as an OSC 8 link to this URL; the cells are still those of `text`.
  href?: string;
}

function tokenText(t: UsageToken): string {
  return t.href ? osc8(t.href, t.text) : t.text;
}

// Only the percentage and the filled run of the bar escalate, and only past
// this line. The per-pane context % uses a three-tier gradient, but this card is
// reference material parked under the preview — colouring it on every render
// would keep pulling the eye back to a number that rarely matters.
const USAGE_ALERT_PCT = 80;

// The countdown rides the shortest window alone. A 7d reset is days out and
// never changes what the reader does next.
const COUNTDOWN_LABEL = "5h";

// U+21BB ↻ read better on paper but is absent from CaskaydiaCove Nerd Font Mono,
// so it fell through to the CJK fallback and drew a double-width glyph inside one
// cell, bleeding over the digit next to it. Nerd Font PUA glyphs are patched to a
// single-cell advance and never leave the primary font.
const COUNTDOWN_ICON = "\u{F0450}"; // nf-md-refresh

// Sub-slot widths. The row width is their sum, and the bar threshold is derived
// from that sum rather than written as its own literal — a literal would keep
// the old threshold when one of these constants moves.
const AGENT_PAD = 2;
const PCT_W = 4; // "100%" / "  1%" / "  --"
const REMAIN_W = 5; // formatRemaining tops out at "4h59m"
const COUNTDOWN_W = 3 + REMAIN_W; // " " + icon + " " + remaining
const COL_GAP = 2;
// Reserved on every row whether or not the file is currently stale. Staleness
// flips with elapsed time, so deriving the row width from the actual suffix
// would make the bar appear and vanish as a usage file crosses 15 minutes.
// Sized for a two-digit age; past 99d the suffix runs one cell long and
// clampUsageTokens trims its tail, which costs nothing that a column depends on
// because the suffix is last on the row.
const STALE_W = 10; // " (29d ago)"

// Neither sibling formatter fits: formatElapsed caps at 99d and renders a
// fresh file as seconds rather than "0m", and formatRemaining counts down
// toward a deadline rather than up from a timestamp.
function formatAge(sec: number): string {
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h`;
  return `${Math.floor(sec / 86400)}d`;
}

export interface UsageLayout {
  cols: string[];
  agentW: number;
  labelW: number;
  bars: boolean;
}

// Union in encounter order rather than by parsed window duration. Both writers
// already emit shortest-window-first, and USAGE_LABEL_RE admits any
// [0-9a-z]{1,8}, so a parser would owe an ordering for labels it cannot rank.
function usageColumns(usages: AgentUsage[]): string[] {
  const out: string[] = [];
  for (const u of usages) {
    for (const w of u.windows) if (!out.includes(w.label)) out.push(w.label);
  }
  return out;
}

// The renderer and the bar threshold must agree on this to the cell: a second
// copy would let a cap or label change move the drawn row without moving the
// width the threshold reasons about, and the result is a wrapped row rather
// than a type error.
function usageCellW(layout: UsageLayout): number {
  return layout.labelW + 1 + (layout.bars ? GAUGE_CELLS + 1 : 0) + PCT_W;
}

export function usageRowWidth(layout: UsageLayout): number {
  const { cols, agentW } = layout;
  const cellW = usageCellW(layout);
  let w = agentW;
  cols.forEach((label, i) => {
    if (i > 0) w += COL_GAP;
    w += cellW;
    if (label === COUNTDOWN_LABEL) w += COUNTDOWN_W;
  });
  return w + STALE_W;
}

// Both entry points narrow to the same set; two copies of the predicate would
// let agentW be sized off a different roster than the rows actually drawn.
function agentsWithWindows(usages: AgentUsage[]): AgentUsage[] {
  return usages.filter((u) => u.windows.length > 0);
}

export function usageLayout(
  usages: AgentUsage[],
  innerWidth: number,
): UsageLayout | null {
  const present = agentsWithWindows(usages);
  if (present.length === 0) return null;
  const cols = usageColumns(present);
  const withBars: UsageLayout = {
    cols,
    agentW: Math.max(...present.map((u) => u.agent.length)) + AGENT_PAD,
    labelW: Math.max(...cols.map((l) => l.length)),
    bars: true,
  };
  return usageRowWidth(withBars) <= innerWidth
    ? withBars
    : { ...withBars, bars: false };
}

function barTokens(
  pct: number,
  alert: boolean,
  cells = GAUGE_CELLS,
): UsageToken[] {
  const filled = gaugeFill(pct, cells);
  return [
    {
      text: GAUGE_FILLED.repeat(filled),
      color: alert ? DOGRUN.err : DOGRUN.fgDim,
    },
    { text: GAUGE_TRACK.repeat(cells - filled), color: DOGRUN.dim },
  ].filter((t) => t.text.length > 0);
}

function usageRowTokens(
  usage: AgentUsage,
  layout: UsageLayout,
  nowSec: number,
): UsageToken[] {
  const { cols, agentW, labelW, bars } = layout;
  const cellW = usageCellW(layout);
  const byLabel = new Map(usage.windows.map((w) => [w.label, w]));
  const out: UsageToken[] = [
    { text: usage.agent.padEnd(agentW), color: DOGRUN.fgDim },
  ];
  cols.forEach((label, i) => {
    if (i > 0) out.push({ text: " ".repeat(COL_GAP), color: DOGRUN.muted });
    const w = byLabel.get(label);
    if (w === undefined) {
      out.push({ text: " ".repeat(cellW), color: DOGRUN.muted });
      if (label === COUNTDOWN_LABEL) {
        out.push({ text: " ".repeat(COUNTDOWN_W), color: DOGRUN.muted });
      }
      return;
    }
    const expired = isWindowExpired(w, nowSec);
    const alert = !expired && w.usedPct >= USAGE_ALERT_PCT;
    out.push({ text: label.padEnd(labelW) + " ", color: DOGRUN.fgDim });
    if (bars) {
      // An elapsed window says the quota reset, not that nothing was spent
      // since — an empty track would assert 0%, which the file cannot support.
      out.push(
        ...(expired
          ? [{ text: " ".repeat(GAUGE_CELLS), color: DOGRUN.muted }]
          : barTokens(w.usedPct, alert)),
      );
      out.push({ text: " ", color: DOGRUN.muted });
    }
    out.push({
      text: (expired ? "--" : `${w.usedPct}%`).padStart(PCT_W),
      color: alert ? DOGRUN.err : DOGRUN.fgDim,
    });
    if (label !== COUNTDOWN_LABEL) return;
    if (expired) {
      // The slot stays reserved: collapsing it would slide only this row's
      // later columns eight cells left.
      out.push({ text: " ".repeat(COUNTDOWN_W), color: DOGRUN.muted });
      return;
    }
    // Ink clips the tail of a <Text> holding "<supplementary-plane glyph>
    // <body>" when a sibling <Text> follows, same as PaneRowLine's segments.
    out.push({ text: " ", color: DOGRUN.fgDim });
    out.push({ text: COUNTDOWN_ICON, color: DOGRUN.fgDim });
    out.push({
      // padEnd alone widens the slot when the writer reports a reset further out
      // than the window name implies, and the columns after it slide right.
      text: " " +
        truncateToCells(formatRemaining(w.resetsAt, nowSec), REMAIN_W)
          .padEnd(REMAIN_W),
      color: DOGRUN.fgDim,
    });
  });
  if (isUsageStale(usage, nowSec)) {
    out.push({
      text: ` (${formatAge(nowSec - usage.updatedAt)} ago)`,
      color: DOGRUN.muted,
    });
  }
  return out;
}

// One row per agent, columns keyed on the union of window labels so an agent
// that lacks a window leaves a gap the eye can land on. Flat token lists rather
// than formatted strings: the percentage and the filled run need their own
// colour, and colouring a pre-joined line would mean re-finding them inside it.
export function usageRows(
  usages: AgentUsage[],
  nowSec: number,
  innerWidth: number,
): UsageToken[][] {
  const layout = usageLayout(usages, innerWidth);
  if (layout === null) return [];
  return agentsWithWindows(usages).map((u) =>
    usageRowTokens(u, layout, nowSec)
  );
}

// The sidebar's card is too narrow for usageRows' two bars per agent (60
// cells), so it keeps one row per agent and draws only the 7d window as a bar:
// that is the budget the reader paces across the week. The 5h window is a
// percentage and the rounded time to its reset, which is what decides whether
// a long task will be cut off. Every slot is reserved whether or not the agent
// has the window, so the columns line up down the card.
const STACKED_BAR_LABEL = "7d";
const STACKED_COUNTDOWN_TAG = ` ${COUNTDOWN_LABEL} `;
const STACKED_TIME_W = 4; // " 42m" / "  5h"
const STACKED_GAUGE_MIN = 4;

function stackedPctToken(
  w: UsageWindow | undefined,
  nowSec: number,
): UsageToken {
  if (w === undefined) return { text: " ".repeat(PCT_W), color: DOGRUN.muted };
  const expired = isWindowExpired(w, nowSec);
  const alert = !expired && w.usedPct >= USAGE_ALERT_PCT;
  return {
    text: (expired ? "--" : `${w.usedPct}%`).padStart(PCT_W),
    color: alert ? DOGRUN.err : DOGRUN.fgDim,
  };
}

export function usageStackedRows(
  usages: AgentUsage[],
  nowSec: number,
  innerWidth: number,
): UsageToken[][] {
  const present = agentsWithWindows(usages);
  if (present.length === 0) return [];
  const nameW = Math.max(...present.map((u) => u.agent.length)) + 1;
  const gaugeW = Math.max(
    STACKED_GAUGE_MIN,
    innerWidth - nameW - 1 - PCT_W - STACKED_COUNTDOWN_TAG.length - PCT_W -
      STACKED_TIME_W,
  );
  return present.map((usage) => {
    const byLabel = new Map(usage.windows.map((w) => [w.label, w]));
    const week = byLabel.get(STACKED_BAR_LABEL);
    const short = byLabel.get(COUNTDOWN_LABEL);
    const weekLive = week !== undefined && !isWindowExpired(week, nowSec);
    const shortLive = short !== undefined && !isWindowExpired(short, nowSec);
    return [
      { text: usage.agent.padEnd(nameW), color: DOGRUN.fgDim },
      // An elapsed window says the quota reset, not that nothing was spent
      // since, so its track stays blank rather than asserting 0%.
      ...(weekLive
        ? barTokens(week.usedPct, week.usedPct >= USAGE_ALERT_PCT, gaugeW)
        : [{ text: " ".repeat(gaugeW), color: DOGRUN.muted }]),
      { text: " ", color: DOGRUN.muted },
      stackedPctToken(week, nowSec),
      { text: STACKED_COUNTDOWN_TAG, color: DOGRUN.muted },
      stackedPctToken(short, nowSec),
      {
        // Truncated to leave the leading space: a reset further out than the
        // window name implies must not run the time into the percentage.
        text: shortLive
          ? truncateToCells(
            formatRemainingRounded(short.resetsAt, nowSec),
            STACKED_TIME_W - 1,
          ).padStart(STACKED_TIME_W)
          : " ".repeat(STACKED_TIME_W),
        color: DOGRUN.muted,
      },
    ];
  });
}

// Rows the stacked card takes, edges included; 0 when there is nothing to draw.
export function usageStackedCardRows(usages: AgentUsage[]): number {
  const present = agentsWithWindows(usages);
  if (present.length === 0) return 0;
  return 2 + present.length;
}

// The preview's bottom edge: the agent, the state (a waiting or failed pane
// names its reason instead), the PR, background work, the context usage and
// the elapsed time. The list rows leave all but the PR to it. When `budget`
// is short, the elapsed time goes first, then the context usage, then the
// background work; the rest is cut by the card.
export function previewFooterTokens(
  row: PaneRow,
  opts: { now?: number; stale?: boolean; budget?: number } = {},
): UsageToken[] {
  const sep: UsageToken = { text: " · ", color: DOGRUN.muted };
  // Groups dropped in descending `drop`; 0 is never dropped.
  const groups: { drop: number; tokens: UsageToken[] }[] = [
    { drop: 0, tokens: [{ text: row.agent, color: DOGRUN.fgChip }] },
  ];
  const meta = STATUS_META[row.status];
  const attention = row.status === "waiting" || row.status === "error";
  const state = attention && row.waitReason ? row.waitReason : meta.short;
  if (state) {
    groups.push({ drop: 0, tokens: [{ text: state, color: meta.color }] });
  }
  if (row.pr) {
    const { primary, others } = row.pr;
    const mark = prMark(primary);
    const ci = primary.total > 0 ? ` ${primary.passed}/${primary.total}` : "";
    const tokens: UsageToken[] = [
      { text: mark.icon, color: mark.color },
      {
        text: ` #${primary.number}${ci}`,
        color: DOGRUN.fgDim,
        href: pullUrl(primary.repo, primary.number),
      },
    ];
    if (others > 0) tokens.push({ text: ` +${others}`, color: DOGRUN.muted });
    if (opts.stale) tokens.push({ text: " stale", color: DOGRUN.muted });
    groups.push({ drop: 0, tokens });
  }
  if (row.status === "running" && row.background) {
    groups.push({
      drop: 1,
      tokens: [{ text: `bg: ${row.background}`, color: DOGRUN.sandy }],
    });
  }
  if (row.contextUsedPct !== null) {
    groups.push({
      drop: 2,
      tokens: [{
        text: `${row.contextUsedPct}%`,
        color: contextPctColor(row.contextUsedPct),
      }],
    });
  }
  const since = elapsedSource(row);
  if (opts.now !== undefined && since !== null && since <= opts.now) {
    groups.push({
      drop: 3,
      tokens: [{ text: formatElapsed(since, opts.now), color: DOGRUN.fgDim }],
    });
  }
  const flat = (gs: typeof groups): UsageToken[] =>
    gs.flatMap((g, i) => i > 0 ? [sep, ...g.tokens] : g.tokens);
  const cells = (ts: UsageToken[]) =>
    ts.reduce((n, t) => n + stringCells(t.text), 0);
  let kept = groups;
  const budget = opts.budget;
  while (budget !== undefined && cells(flat(kept)) > budget) {
    const top = Math.max(...kept.map((g) => g.drop));
    if (top === 0) break;
    const at = kept.findIndex((g) => g.drop === top);
    kept = kept.filter((_g, i) => i !== at);
  }
  return flat(kept);
}

// Ink clips against the root box height, so a wrapped row would silently
// eat the bottom pane row instead of overflowing visibly.
export function clampUsageTokens(
  tokens: UsageToken[],
  budget: number,
): UsageToken[] {
  const kept: UsageToken[] = [];
  let used = 0;
  for (const t of tokens) {
    const w = stringCells(t.text);
    if (used + w <= budget) {
      kept.push(t);
      used += w;
      continue;
    }
    const room = budget - used;
    if (room > 0) kept.push({ ...t, text: truncateToCells(t.text, room) });
    break;
  }
  return kept;
}

// --- Titled card ---

// A rounded frame whose top edge carries a title, as `╭─ title ─────╮`. Ink
// draws no border titles, so the top edge is a Text row of its own and the Box
// below it draws the other three sides.
const CARD_TOP_LEFT = "╭─ ";

interface CardProps {
  title: UsageToken[];
  width: number;
  height?: number;
  // Right-aligned on the bottom edge, as `╰──── footer ─╯`.
  footer?: UsageToken[];
  children?: React.ReactNode;
}

export const Card: React.FC<CardProps> = (
  { title, width, height, footer, children }: CardProps,
) => {
  // CARD_TOP_LEFT + title + " " + at least one "─" + "╮"
  const shown = clampUsageTokens(title, Math.max(0, width - 6));
  const titleCells = shown.reduce((n, t) => n + stringCells(t.text), 0);
  const rule = "─".repeat(Math.max(1, width - 5 - titleCells));
  return (
    <Box flexDirection="column" width={width} height={height}>
      <Box>
        <Text color={DOGRUN.dim}>{CARD_TOP_LEFT}</Text>
        {shown.map((t, i) => (
          <React.Fragment key={i}>
            <Text color={t.color} bold={i === 0}>{t.text}</Text>
          </React.Fragment>
        ))}
        <Text color={DOGRUN.dim}>{" " + rule + "╮"}</Text>
      </Box>
      <Box
        flexDirection="column"
        flexGrow={1}
        borderStyle="round"
        borderTop={false}
        borderBottom={footer === undefined}
        borderColor={DOGRUN.dim}
        paddingX={1}
      >
        {children}
      </Box>
      {footer !== undefined && <CardFooter tokens={footer} width={width} />}
    </Box>
  );
};

// Ink draws no text on a border either, so a card with a footer leaves its
// bottom side off and draws this row in its place.
const CardFooter: React.FC<{ tokens: UsageToken[]; width: number }> = (
  { tokens, width },
) => {
  // "╰" + at least one "─" + " " + tokens + " ─╯"
  const shown = clampUsageTokens(tokens, Math.max(0, width - 6));
  const cells = shown.reduce((n, t) => n + stringCells(t.text), 0);
  const rule = "─".repeat(Math.max(1, width - 5 - cells));
  return (
    <Box>
      <Text color={DOGRUN.dim}>{"╰" + rule + " "}</Text>
      {shown.map((t, i) => (
        <React.Fragment key={i}>
          <Text color={t.color}>{tokenText(t)}</Text>
        </React.Fragment>
      ))}
      <Text color={DOGRUN.dim}>{" ─╯"}</Text>
    </Box>
  );
};

// Rows the Usage card takes: top edge, one row per agent, bottom border.
export function usageCardRows(usageCount: number): number {
  return usageCount + 2;
}

// Border (2) + paddingX (2).
export const CARD_CHROME_COLS = 4;

interface UsageCardProps {
  usages: AgentUsage[];
  now: number;
  width: number;
  // The sidebar's one-bar layout (usageStackedRows).
  stacked?: boolean;
}

export const UsageCard: React.FC<UsageCardProps> = (
  { usages, now, width, stacked = false }: UsageCardProps,
) => {
  const inner = Math.max(0, width - CARD_CHROME_COLS);
  const rows = stacked
    ? usageStackedRows(usages, now, inner)
    : usageRows(usages, now, inner);
  return (
    <Card title={[{ text: "Usage", color: DOGRUN.fg }]} width={width}>
      {rows.map((row, ri) => (
        <Box key={ri}>
          {clampUsageTokens(row, inner).map((t, i) => (
            // Ink 7 types Text's props as a closed object, so `key` on it fails
            // type-check (TS2322) even though React treats key as reserved.
            <React.Fragment key={i}>
              <Text color={t.color}>{t.text}</Text>
            </React.Fragment>
          ))}
        </Box>
      ))}
    </Card>
  );
};

// --- Empty state ---

export interface EmptyMessage {
  title: string;
  detail: string;
}

// `shown` counts the rows of the current screen after the filter; `agents`
// counts the agent panes before it. `tmuxError` is fetchPanes' own: a list
// tmux did not answer for is no evidence that there are no agents.
export function emptyMessage(opts: {
  tmuxError?: string | null;
  screen: ListScreen;
  agents: number;
  shown: number;
}): EmptyMessage | null {
  if (opts.tmuxError) {
    return {
      title: "tmux server not running",
      detail: opts.tmuxError.split("\n")[0],
    };
  }
  if (opts.shown > 0) return null;
  if (opts.screen === "free") {
    return { title: "No free windows", detail: "Every window has an agent" };
  }
  if (opts.agents === 0) {
    return {
      title: "No agents",
      detail: "Start claude, codex, opencode or agy in a tmux pane",
    };
  }
  return {
    title: "No unlabeled agents waiting or idle",
    detail: opts.agents === 1
      ? "1 agent is hidden by the filter"
      : `${opts.agents} agents are hidden by the filter`,
  };
}

interface EmptyStateProps {
  message: EmptyMessage;
  width: number;
  height: number;
}

export const EmptyState: React.FC<EmptyStateProps> = (
  { message, width, height }: EmptyStateProps,
) => (
  <Box
    flexDirection="column"
    width={width}
    height={height}
    justifyContent="center"
    alignItems="center"
  >
    {height >= 1 && (
      <Text color={DOGRUN.fgDim}>{truncateToCells(message.title, width)}</Text>
    )}
    {height >= 2 && (
      <Text color={DOGRUN.muted}>
        {truncateToCells(message.detail, width)}
      </Text>
    )}
  </Box>
);

// --- Key-hint bar ---

// U+21B5 ↵ is absent from CaskaydiaCove Nerd Font Mono and would fall back to
// a double-width glyph inside one cell, as ↻ did for the countdown.
export const ENTER_ICON = "\u{F0311}"; // nf-md-keyboard-return

export const HINT_GAP = "   ";

export function chipTokens(
  text: string,
  color: string,
  fill: string,
): UsageToken[] {
  return [
    { text: PILL_LEFT, color: fill },
    { text, color, backgroundColor: fill },
    { text: PILL_RIGHT, color: fill },
  ];
}

export interface HintState {
  filterEnabled: boolean;
  // Seconds until the auto-cycle's next move, or null while it is off.
  autoRemaining: number | null;
  screen: ListScreen;
  empty: boolean;
}

// The bottom row: a pill naming the view when it is not the plain agent list
// (the wait/idle filter, or the free windows), then each key as a chip
// followed by what it does. Enter, j / k and q are left out: every list moves
// and closes that way, and spending the row on them cut `p` and `a` off the
// popup's list beside an open preview. An empty list keeps only the keys that
// still act. A row wider than `width` is drawn compact, which fits all six
// keys in the 48-column sidebar; whatever still does not fit is dropped whole
// from the right, so the order is the priority.
export function hintTokens(
  { filterEnabled, autoRemaining, screen, empty }: HintState,
  width = Infinity,
): UsageToken[] {
  const clear: [string, string][] = filterEnabled ? [["w", "clear"]] : [];
  const preview: [string, string][] = empty ? [] : [["p", "preview"]];
  const keys: [string, string][] = screen === "free"
    ? [["f", "agents"], ...preview]
    : empty
    ? [...clear, ["f", "free"]]
    : [
      ["n", "next wait"],
      ["w", filterEnabled ? "clear" : "filter"],
      ["f", "free"],
      ["m", "label"],
      ...preview,
      ["a", autoRemaining === null ? "auto" : "stop"],
    ];
  const pills = screen === "free" ? [" free windows "] : [
    ...(autoRemaining === null ? [] : [` auto ${autoRemaining}s `]),
    ...(filterEnabled ? [" wait/idle "] : []),
  ];
  const pillGroups = pills.map((pill) =>
    chipTokens(pill, DOGRUN.fg, DOGRUN.muted)
  );
  const full = [
    ...pillGroups,
    ...keys.map(([key, label]) => [
      ...chipTokens(key, DOGRUN.accent, DOGRUN.bgChip),
      { text: " " + label, color: DOGRUN.fgDim },
    ]),
  ];
  // The key on its chip colour without the rounded caps, one-word labels,
  // and one space between.
  const compact = [
    ...pillGroups,
    ...keys.map(([key, label]) => [
      { text: key, color: DOGRUN.accent, backgroundColor: DOGRUN.bgChip },
      {
        text: " " + (label === "next wait" ? "wait" : label),
        color: DOGRUN.fgDim,
      },
    ]),
  ];
  const cells = (ts: UsageToken[]) =>
    ts.reduce((n, t) => n + stringCells(t.text), 0);
  const rowCells = (groups: UsageToken[][], gap: string) =>
    groups.reduce((n, g) => n + cells(g), 0) +
    stringCells(gap) * Math.max(0, groups.length - 1);
  const [groups, gap] = rowCells(full, HINT_GAP) <= width
    ? [full, HINT_GAP]
    : [compact, " "];
  const out: UsageToken[] = [];
  let used = 0;
  for (const group of groups) {
    const lead: UsageToken[] = out.length > 0
      ? [{ text: gap, color: DOGRUN.muted }]
      : [];
    const add = cells([...lead, ...group]);
    if (used + add > width) break;
    out.push(...lead, ...group);
    used += add;
  }
  return out;
}

interface HintBarProps extends HintState {
  width: number;
}

export const HintBar: React.FC<HintBarProps> = (
  { width, ...state }: HintBarProps,
) => (
  <Box marginTop={1}>
    {hintTokens(state, width).map((t, i) => (
      <React.Fragment key={i}>
        <Text color={t.color} backgroundColor={t.backgroundColor}>
          {t.text}
        </Text>
      </React.Fragment>
    ))}
  </Box>
);
