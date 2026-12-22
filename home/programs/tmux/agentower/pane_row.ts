// Pure types + `tmux list-panes -F` format + row parser.
// Extracted from agentower.tsx so non-TUI tools (agentower-doctor, tests) can reuse
// the SSOT without pulling in React / Ink.

import {
  type AgentProcess,
  parseTitleIdentity,
  topLevelCodexPid,
} from "../shared/agent-presence.ts";
import type { RowPr } from "./pr_status.ts";

export type PaneStatus = "running" | "waiting" | "idle" | "error" | "";

// User-defined session label. Written by Agentower itself (not by agent
// hooks) via `set-option -p -t <paneId> @pane_user_label <value>`. Empty
// string means "no label" (= none). The label set takes display priority
// over PaneStatus in row-1: see displayMeta() in components.tsx.
export type UserLabel = "" | "review" | "parked" | "feedback" | "pending";

// Agents whose sessions Agentower surfaces. PaneRow.agent stays `string` because
// `@pane_agent` is read verbatim from tmux and may legitimately be empty or any
// other value (a pane running none of the agents below). isLivePaneCommand applies the
// allowlist; PaneRow.agent is not narrowed at the parser layer.
export type Agent = "claude" | "opencode" | "codex" | "agy";

// Per-agent allowlist of `pane_current_command` values that mark a *live* AI
// session pane (vs a stale pane whose AI process has exited and dropped back to
// the login shell). macOS p_comm is capped at 15 chars, so opencode's wrapper
// surfaces as `.opencode-wrapp` empirically; `.opencode-wrapped` is included
// defensively in case the cap changes in a future macOS / kernel.
export function isLivePaneCommand(agent: string, cmd: string): boolean {
  switch (agent) {
    case "claude":
      return cmd === ".claude-wrapped" || cmd === "claude" || cmd === "node";
    case "opencode":
      return cmd === ".opencode-wrapp" || cmd === ".opencode-wrapped" ||
        cmd === "opencode";
    case "codex":
      return cmd === ".codex-wrapped" || cmd === "codex";
    case "agy":
      return cmd === "agy";
    default:
      return false;
  }
}

export interface PaneRow {
  startup?: boolean;
  paneId: string;
  target: string;
  currentCommand: string;
  currentPath: string;
  agent: string;
  status: PaneStatus;
  startedAtSec: number | null;
  cwd: string;
  worktreeBranch: string;
  subagents: string;
  prompt: string;
  sessionSummary?: string;
  waitReason: string;
  currentTool: string;
  sessionId: string;
  lastTool: string;
  lastEditFile: string;
  lastActivityAtSec: number | null;
  currentToolSubject: string;
  lastToolSubject: string;
  lastToolError: string;
  contextUsedPct: number | null;
  userLabel: UserLabel;
  // What a running pane waits for between turns ("shell 1 · agent 1"), and
  // when its last capped shell runs out; "" / null when nothing is pending.
  background: string;
  backgroundUntilSec: number | null;
  // Filled by agentower.tsx's fetchPanes from a git lookup, never by parseRow:
  // the tmux row carries only the cwd, and parseRow stays a pure parser that
  // agentower-doctor shares.
  repoName?: string;
  worktreeName?: string;
  // `owner/name` of the github.com remote, and the branch origin/HEAD names;
  // filled by the same lookup.
  repoSlug?: string;
  defaultBranch?: string;
  // The repository a bare `#123` on this row or in its preview links to
  // (pr_status.ts issueSlugFromConfig); "" when there is none.
  issueSlug?: string;
  // Filled by agentower.tsx from the PR cache (pr_status.ts).
  pr?: RowPr | null;
  // Set by agentower.tsx while an `x` / `X` on the row is under way.
  stopping?: boolean;
}

// Status → display metadata. Mirrors bash tmux-window-picker.sh:59-78 (icon + short text).
// Colors are vim-dogrun hex values (see github.com/wadackel/vim-dogrun colors/dogrun.vim):
// Constant (#73c1a9) / Keyword (#ac8b83) / Comment (#545c8c) / Error (#ff9494) / Normal (#9ea3c0).
export const STATUS_META = {
  running: { color: "#73c1a9", short: "run", icon: "●" },
  waiting: { color: "#ac8b83", short: "wait", icon: "◐" },
  idle: { color: "#545c8c", short: "idle", icon: "○" },
  // ●◐○ are all in CaskaydiaCove Nerd Font Mono, but U+2716 ✖ is not — it fell
  // through to the CJK fallback and drew double-width inside one cell.
  error: { color: "#ff9494", short: "err", icon: "\u{F0156}" }, // nf-md-close
  "": { color: "#9ea3c0", short: "", icon: " " },
} as const;

// UserLabel → display metadata. Same shape as STATUS_META so displayMeta() in
// components.tsx can pick from either. Icons are Nerd Font Material Design
// (1 cell wide in CaskaydiaCove Nerd Font Mono); colors are dogrun palette
// hex values matching DOGRUN.* in components.tsx. PUA code points are emitted
// inline here because the CLAUDE.md "Private Use Area glyphs at runtime" rule
// applies to files generated at install time, not to TypeScript sources.
export const USER_LABEL_META = {
  "": { color: "#9ea3c0", short: "", icon: " " },
  review: { color: "#929be5", short: "review", icon: "\u{F0996}" }, // nf-md-comment-eye
  parked: { color: "#a8a384", short: "parked", icon: "\u{F051F}" }, // nf-md-timer-sand — external-blocked / waiting on CI / replies
  feedback: { color: "#ac8b83", short: "feedback", icon: "\u{F0CDE}" }, // nf-md-thumbs-up-down
  pending: { color: "#a6afff", short: "pending", icon: "\u{F00C3}" }, // nf-md-bookmark-outline
} as const;

// Cycling order for `m` / Left / Right in Agentower. Length 5 so `(idx + 1) % 5`
// closes the loop back to "" (none). The order is intentional, not derived
// from Object.keys(USER_LABEL_META) — Object.keys order is technically
// guaranteed for string keys in modern JS but the explicit array makes the
// cycle a first-class part of the contract.
export const USER_LABEL_CYCLE: readonly UserLabel[] = [
  "",
  "review",
  "parked",
  "feedback",
  "pending",
] as const;

// Step through Agentower's label cycle: 1 for `m` and Right, -1 for Left.
// Unknown / out-of-cycle input is treated as "" so the cycle restarts from
// the head.
export function nextUserLabel(current: UserLabel, step: 1 | -1 = 1): UserLabel {
  const idx = Math.max(USER_LABEL_CYCLE.indexOf(current), 0);
  const len = USER_LABEL_CYCLE.length;
  return USER_LABEL_CYCLE[(idx + step + len) % len];
}

// A free-text value (a path, a command name, an @pane_* value) with every control
// byte replaced by a space in tmux itself, so no value can carry the line break
// that ends a pane or the US that separates fields. The range starts at \x01: a
// literal US in the format would itself count as a separator, and tmux reads the
// `:` of [[:cntrl:]] as the end of the modifier. tmux's regex skips a value that
// is not valid UTF-8, which APFS paths and the hooks' writes never are.
function oneLine(name: string): string {
  return `#{s/[\x01- ]/ /:${name}}`;
}

// Format string passed to `tmux list-panes -a -F ...`. US (\x1f) separates fields
// and a line break ends a pane. Session and window names need no oneLine: tmux
// refuses a name holding a control byte.
// Field count = 25; parseRow's malformed-check below must match.
export const TMUX_FORMAT = [
  "#{pane_id}",
  "#{session_name}:#{window_index}.#{pane_index}",
  oneLine("pane_current_command"),
  oneLine("pane_current_path"),
  ...[
    "agent",
    "status",
    "started_at",
    "cwd",
    "worktree_branch",
    "subagents",
    "prompt",
    "wait_reason",
    "current_tool",
    "session_id",
    "last_tool",
    "last_edit_file",
    "last_activity_at",
    "current_tool_subject",
    "last_tool_subject",
    "last_tool_error",
    "context_used_pct",
    "user_label",
    "user_label_session",
    "background",
    "background_until",
  ].map((name) => oneLine(`@pane_${name}`)),
].join("\x1f");

const NUMERIC = /^\d+$/;

function parseIntOrNull(raw: string): number | null {
  return NUMERIC.test(raw) ? Number.parseInt(raw, 10) : null;
}

function normalizeStatus(raw: string): PaneStatus {
  return Object.hasOwn(STATUS_META, raw) ? (raw as PaneStatus) : "";
}

function normalizeUserLabel(raw: string): UserLabel {
  return Object.hasOwn(USER_LABEL_META, raw) ? (raw as UserLabel) : "";
}

// Reader-side ANSI / control-byte choke point. Defense-in-depth against an
// attacker-controlled directory / branch / path leaking ESC sequences into
// `tmux list-panes -F` output (e.g. `/tmp/$'\x1b]0;pwn\x07'`). Writer-side
// sanitization stays trustless — every text field that flows from the kernel
// or `@pane_*` value into Ink rendering passes through here. C1 controls
// (U+0080–U+009F) count too: U+009B is a CSI on its own in some terminals.
const CONTROL_BYTE_RE = /[\x00-\x1f\x7f-\x9f]/g;

export function stripControlBytes(raw: string): string {
  return raw.replace(CONTROL_BYTE_RE, " ");
}

// Parse one line of `tmux list-panes -a -F TMUX_FORMAT` output into a PaneRow.
// Returns null when the line is malformed (not 25 fields, or an empty pane_id).
export function parseRow(line: string): PaneRow | null {
  const fields = line.split("\x1f");
  if (fields.length !== 25) return null;
  const [
    paneId,
    target,
    currentCommand,
    currentPath,
    agent,
    status,
    startedAt,
    cwd,
    worktreeBranch,
    subagents,
    prompt,
    waitReason,
    currentTool,
    sessionId,
    lastTool,
    lastEditFile,
    lastActivityAt,
    currentToolSubject,
    lastToolSubject,
    lastToolError,
    contextUsedPct,
    userLabel,
    userLabelSession,
    background,
    backgroundUntil,
  ] = fields;
  if (!paneId) return null;
  // Gate the user label on session identity: only honor it when the session
  // it was attached to is still the pane's current session. A new agent
  // session writes a fresh @pane_session_id, so a label left over from a
  // closed session falls through to "" (none) instead of leaking forward.
  // userLabelSession is consumed here and intentionally NOT exposed on
  // PaneRow — consumers only need the already-normalized userLabel.
  const effectiveUserLabel =
    stripControlBytes(userLabelSession) === stripControlBytes(sessionId)
      ? normalizeUserLabel(userLabel)
      : "";
  return {
    paneId: stripControlBytes(paneId),
    target: stripControlBytes(target),
    currentCommand: stripControlBytes(currentCommand),
    currentPath: stripControlBytes(currentPath),
    agent: stripControlBytes(agent),
    status: normalizeStatus(status),
    startedAtSec: parseIntOrNull(startedAt),
    cwd: stripControlBytes(cwd),
    worktreeBranch: stripControlBytes(worktreeBranch),
    subagents: stripControlBytes(subagents),
    prompt: stripControlBytes(prompt),
    waitReason: stripControlBytes(waitReason),
    currentTool: stripControlBytes(currentTool),
    sessionId: stripControlBytes(sessionId),
    lastTool: stripControlBytes(lastTool),
    lastEditFile: stripControlBytes(lastEditFile),
    lastActivityAtSec: parseIntOrNull(lastActivityAt),
    currentToolSubject: stripControlBytes(currentToolSubject),
    lastToolSubject: stripControlBytes(lastToolSubject),
    lastToolError: stripControlBytes(lastToolError),
    contextUsedPct: parseIntOrNull(contextUsedPct),
    userLabel: effectiveUserLabel,
    background: stripControlBytes(background),
    backgroundUntilSec: parseIntOrNull(backgroundUntil),
  };
}

// The hook writes a shell-only wait once, at Stop, and nothing runs when its
// time is up; the reader turns it into the idle-prompt wait it stands for.
export function expireBackground(row: PaneRow, nowSec: number): PaneRow {
  if (
    row.status !== "running" || !row.background ||
    row.backgroundUntilSec === null || nowSec < row.backgroundUntilSec
  ) return row;
  return {
    ...row,
    status: "waiting",
    waitReason: "idle prompt",
    background: "",
    backgroundUntilSec: null,
  };
}

export interface PaneSnapshot {
  row: PaneRow;
  // null when the pane's process has exited and `remain-on-exit` keeps the
  // pane (`#{pane_dead}`): it still holds its window, but is no agent's and
  // nothing to restore.
  panePid: number | null;
  windowId: string;
  sessionName: string;
  windowIndex: string;
  // The pane a client switching to this window would land on.
  active: boolean;
  windowActivitySec: number | null;
  title: string;
}

export const PANE_SNAPSHOT_FORMAT =
  `${TMUX_FORMAT}\x1f#{pane_pid}\x1f#{pane_dead}` +
  `\x1f${oneLine("pane_start_path")}` +
  "\x1f#{window_id}\x1f#{session_name}\x1f#{window_index}" +
  `\x1f#{pane_active}\x1f#{window_activity}\x1f${oneLine("pane_title")}`;
const ROW_FIELD_COUNT = TMUX_FORMAT.split("\x1f").length;

// A dead pane prints an empty pane_pid; a live one must name its process. tmux
// reads pane_current_path from the pane's process, so a dead pane has none, and
// the directory it was started in stands for it.
export function parsePaneSnapshot(line: string): PaneSnapshot | null {
  const fields = line.split("\x1f");
  if (fields.length !== ROW_FIELD_COUNT + 9) return null;
  const parsed = parseRow(fields.slice(0, ROW_FIELD_COUNT).join("\x1f"));
  const [
    panePid,
    paneDead,
    startPath,
    windowId,
    sessionName,
    windowIndex,
    paneActive,
    windowActivity,
    title,
  ] = fields.slice(ROW_FIELD_COUNT);
  if (!parsed) return null;
  const dead = paneDead === "1";
  const pid = parseIntOrNull(panePid);
  if (!dead && (pid === null || pid <= 0)) return null;
  const row = dead && !parsed.currentPath
    ? { ...parsed, currentPath: stripControlBytes(startPath) }
    : parsed;
  return {
    row,
    panePid: dead ? null : pid,
    windowId,
    sessionName: stripControlBytes(sessionName),
    windowIndex: stripControlBytes(windowIndex),
    active: paneActive === "1",
    windowActivitySec: parseIntOrNull(windowActivity),
    title,
  };
}

// A dead pane keeps its command and title, and would cost each caller a `ps`.
export function isStartupCodex({ row, title, panePid }: PaneSnapshot): boolean {
  if (panePid === null) return false;
  if (!isLivePaneCommand("codex", row.currentCommand)) return false;
  const identity = parseTitleIdentity(title);
  return identity !== null &&
    !(row.agent === "codex" && row.sessionId.startsWith(identity));
}

// The pane with nothing an agent wrote: a pane that is not, or not yet, a
// registered agent session must not show the @pane_* values a previous
// session left behind.
function blankRow(row: PaneRow): PaneRow {
  return {
    paneId: row.paneId,
    target: row.target,
    currentCommand: row.currentCommand,
    currentPath: row.currentPath,
    agent: "",
    status: "",
    sessionId: "",
    cwd: row.currentPath,
    worktreeBranch: "",
    subagents: "",
    prompt: "",
    waitReason: "",
    currentTool: "",
    lastTool: "",
    lastEditFile: "",
    currentToolSubject: "",
    lastToolSubject: "",
    lastToolError: "",
    startedAtSec: null,
    lastActivityAtSec: null,
    contextUsedPct: null,
    userLabel: "",
    background: "",
    backgroundUntilSec: null,
  };
}

function startupRow(row: PaneRow): PaneRow {
  return { ...blankRow(row), startup: true, agent: "codex", status: "idle" };
}

export function selectPaneRows(
  snapshots: PaneSnapshot[],
  procs: Map<number, AgentProcess>,
): PaneRow[] {
  return snapshots.flatMap((snapshot) => {
    const { row, panePid } = snapshot;
    // A dead pane keeps the command it ran, so it would pass as a live agent.
    if (panePid === null) return [];
    if (isStartupCodex(snapshot)) {
      return topLevelCodexPid(panePid, procs) === null ? [] : [startupRow(row)];
    }
    return isLivePaneCommand(row.agent, row.currentCommand) ? [row] : [];
  });
}

// A tmux window no agent is running in, shown as the pane a client would land
// on. inRepo is filled by agentower.tsx's fetchPanes from the same git lookup
// that fills repoName.
export interface FreeWindow {
  // Order the list only; a jump goes by row.paneId.
  sessionName: string;
  windowIndex: string;
  otherCommands: string[];
  activitySec: number | null;
  inRepo: boolean;
  row: PaneRow;
}

// Longest untouched first: the window least likely to hold work in progress.
// selfPaneId is the pane Agentower itself runs in, when it runs in one: its
// window would otherwise list as free and preview its own screen.
export function selectFreeWindows(
  snapshots: PaneSnapshot[],
  agentRows: PaneRow[],
  selfPaneId: string | null,
): FreeWindow[] {
  const taken = new Set(agentRows.map((row) => row.paneId));
  if (selfPaneId) taken.add(selfPaneId);
  const byWindow = new Map<string, PaneSnapshot[]>();
  for (const snapshot of snapshots) {
    const panes = byWindow.get(snapshot.windowId);
    if (panes) panes.push(snapshot);
    else byWindow.set(snapshot.windowId, [snapshot]);
  }
  const free: FreeWindow[] = [];
  for (const panes of byWindow.values()) {
    if (panes.some((pane) => taken.has(pane.row.paneId))) continue;
    const shown = panes.find((pane) => pane.active) ?? panes[0];
    free.push({
      sessionName: shown.sessionName,
      windowIndex: shown.windowIndex,
      otherCommands: panes
        .filter((pane) => pane !== shown)
        .map((pane) => pane.row.currentCommand)
        .filter((command) => command !== ""),
      activitySec: shown.windowActivitySec,
      inRepo: false,
      row: blankRow(shown.row),
    });
  }
  return free.sort((a, b) =>
    (a.activitySec ?? -1) - (b.activitySec ?? -1) ||
    (a.sessionName < b.sessionName
      ? -1
      : a.sessionName > b.sessionName
      ? 1
      : 0) ||
    Number(a.windowIndex) - Number(b.windowIndex)
  );
}
