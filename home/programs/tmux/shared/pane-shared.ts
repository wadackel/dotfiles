// Shared contract + pure helpers + transition builders for the agent-status
// SSOT system. Imported by claude-pane-status.ts, codex-pane-status.ts,
// agy-pane-status.ts and opencode/plugin_logic.ts; the last one runs inside opencode's own Bun and
// reaches this file through the symlink published next to the plugin.
//
// Web-standard API ONLY. Do NOT add Deno.* / Bun.* / node:* — this file holds
// the contract and pure helpers, and I/O stays in each agent's writer.

// --- Op type ---

export type Op =
  | { kind: "set"; key: string; value: string }
  | { kind: "unset"; key: string };

// --- @pane_* key contract ---
//
// PaneOptionKey is the literal union of every key the agents may write. Each
// agent only owns a subset (see ALL_PANE_OPTIONS_FOR_<AGENT> below).
// Agentower reads a superset declared in pane_row.ts:TMUX_FORMAT.

export type PaneOptionKey =
  | "@pane_agent"
  | "@pane_status"
  | "@pane_session_id"
  | "@pane_started_at"
  | "@pane_cwd"
  | "@pane_worktree_branch"
  | "@pane_worktree_path"
  | "@pane_subagents"
  | "@pane_pending_subagent_notifications"
  | "@pane_pending_teardown"
  | "@pane_prompt"
  | "@pane_wait_reason"
  | "@pane_current_tool"
  | "@pane_current_tool_use_id"
  | "@pane_last_tool"
  | "@pane_last_edit_file"
  | "@pane_last_activity_at"
  | "@pane_current_tool_subject"
  | "@pane_last_tool_subject"
  | "@pane_last_tool_error"
  | "@pane_main_stopped"
  | "@pane_context_used_pct"
  | "@pane_background"
  | "@pane_background_until"
  | "@pane_permission_agents"
  | "@pane_schedule_prompts"
  | "@pane_user_turn"
  | "@pane_turn"
  | "@pane_dialog"
  | "@pane_open_question"
  | "@pane_unread_reply"
  | "@pane_idle_prompt";

// Per-agent flat key arrays. Used by writers for full-teardown unset on
// SessionEnd. Order matches each writer's pre-refactor ALL_PANE_OPTIONS so
// substitution is byte-identical.

export const ALL_PANE_OPTIONS_FOR_CLAUDE = [
  "@pane_agent",
  "@pane_status",
  "@pane_session_id",
  "@pane_started_at",
  "@pane_cwd",
  "@pane_worktree_branch",
  "@pane_worktree_path",
  "@pane_subagents",
  "@pane_pending_teardown",
  "@pane_prompt",
  "@pane_wait_reason",
  "@pane_current_tool",
  "@pane_last_tool",
  "@pane_last_edit_file",
  "@pane_last_activity_at",
  "@pane_current_tool_subject",
  "@pane_last_tool_subject",
  "@pane_last_tool_error",
  "@pane_context_used_pct",
  "@pane_background",
  "@pane_background_until",
  "@pane_permission_agents",
  "@pane_schedule_prompts",
  "@pane_user_turn",
  "@pane_turn",
  "@pane_dialog",
  "@pane_open_question",
  "@pane_unread_reply",
  "@pane_idle_prompt",
] as const satisfies readonly PaneOptionKey[];

export const ALL_PANE_OPTIONS_FOR_CODEX = [
  "@pane_agent",
  "@pane_status",
  "@pane_session_id",
  "@pane_started_at",
  "@pane_cwd",
  "@pane_prompt",
  "@pane_wait_reason",
  "@pane_current_tool",
  "@pane_current_tool_use_id",
  "@pane_last_tool",
  "@pane_last_activity_at",
  "@pane_context_used_pct",
  "@pane_last_tool_error",
  "@pane_subagents",
  "@pane_pending_subagent_notifications",
  "@pane_pending_teardown",
  "@pane_main_stopped",
  "@pane_worktree_branch",
  "@pane_worktree_path",
  "@pane_last_edit_file",
  "@pane_current_tool_subject",
  "@pane_last_tool_subject",
] as const satisfies readonly PaneOptionKey[];

export const ALL_PANE_OPTIONS_FOR_OPENCODE = [
  "@pane_agent",
  "@pane_status",
  "@pane_session_id",
  "@pane_started_at",
  "@pane_cwd",
  "@pane_prompt",
  "@pane_wait_reason",
  "@pane_current_tool",
  "@pane_last_tool",
  "@pane_last_activity_at",
] as const satisfies readonly PaneOptionKey[];

export const ALL_PANE_OPTIONS_FOR_AGY = [
  "@pane_agent",
  "@pane_status",
  "@pane_session_id",
  "@pane_started_at",
  "@pane_cwd",
  "@pane_prompt",
  "@pane_wait_reason",
  "@pane_current_tool",
  "@pane_current_tool_subject",
  "@pane_last_tool",
  "@pane_last_tool_subject",
  "@pane_last_tool_error",
  "@pane_last_activity_at",
  "@pane_subagents",
  "@pane_background",
  "@pane_last_edit_file",
] as const satisfies readonly PaneOptionKey[];

// Keys that belong to claude only. codex resume path uses
// `unsetOps(CLAUDE_ONLY_KEYS)` to drop stale claude-attributed pane state
// when the same pane is reused for a codex session.
export const CLAUDE_ONLY_KEYS = [
  "@pane_subagents",
  "@pane_pending_teardown",
  "@pane_turn",
  "@pane_dialog",
  "@pane_open_question",
  "@pane_unread_reply",
  "@pane_idle_prompt",
  "@pane_worktree_branch",
  "@pane_worktree_path",
  "@pane_background",
  "@pane_background_until",
  "@pane_permission_agents",
  "@pane_schedule_prompts",
  "@pane_user_turn",
] as const satisfies readonly PaneOptionKey[];

// Keys owned by Agentower itself (read AND written by agentower.tsx, not by
// any agent hook). These keys appear in TMUX_FORMAT so Agentower can read
// them but are intentionally absent from ALL_PANE_OPTIONS_FOR_<AGENT>. The
// contract test in pane-shared_test.ts subtracts this set from the
// "TMUX_FORMAT keys ⊆ ⋃ writer keys" check so Agentower-owned keys do not
// trigger a false-positive contract violation. State written here lives
// for the pane's lifetime only (no SessionEnd teardown by agents needed).
//
// @pane_user_label_session records the @pane_session_id that was current when
// the label was written. Agentower reads it to gate label display: when the
// recorded session no longer matches the pane's current @pane_session_id (a
// new agent session was started on the same pane), parseRow normalizes the
// label to "" so a stale label from a closed session does not leak into the
// new one. This keys the fix on session identity, not on unreliable close
// hooks. claude-pane-status.ts moves it along when `←` forks a session into
// the background, because that is the same conversation under a new id.
export const AGENTOWER_OWNED_KEYS = [
  "@pane_user_label",
  "@pane_user_label_session",
] as const satisfies readonly string[];

// --- Length constants ---

export const PROMPT_MAX_CHARS = 40;
export const TOOL_SUBJECT_MAX_CHARS = 24;
export const TOOL_ERROR_MAX_CHARS = 40;

// --- session_id allowlist ---

// Conservative allowlist for session_id when used as a path segment (Agentower
// reads `~/.claude/tasks/<sessionId>/*.json`) or written to @pane_session_id.
// Claude Code session ids are UUIDs, codex / opencode use UUID-shape or
// name-like ids — all fit within this regex. Rejecting anything else closes
// the `sessionId = "../something"` directory traversal class at every
// boundary that consumes it (writer selfHealOps + Agentower reader).
export const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

// --- @pane_subagents list ---

// `|` and `:` are reserved by the list encoding, so strip them from caller-
// supplied values to keep the list parsable. Input comes from agent hook data,
// not user free-text, so collision is rare — defensive only.
export function sanitizeListToken(raw: string): string {
  return raw.replace(/[|:]/g, "-");
}

// Same ":id" suffix convention as removeSubagent. Matching the full "Type:id"
// entry instead would let SubagentStart and tool-event self-heal register the
// same agent under different types (e.g. "Explore:a1" vs "subagent:a1"), and
// removeSubagent only deletes one entry per id — the leftover would keep
// count() > 0 and Stop deferring forever.
export function hasSubagent(list: string, id: string): boolean {
  if (!list || !id) return false;
  const target = sanitizeListToken(id);
  return list.split("|").some((e) => e.endsWith(`:${target}`));
}

// Append "Type:id" to a pipe-sep list. Returns the new list string.
// Dedupe is id-based (see hasSubagent) so a sequential re-append — a
// named agent re-Started under the same id, or SubagentStart arriving after
// tool-event self-heal already registered the id — cannot double-register.
export function appendSubagent(list: string, type: string, id: string): string {
  if (hasSubagent(list, id)) return list;
  const t = sanitizeListToken(type);
  const i = sanitizeListToken(id);
  const entry = `${t}:${i}`;
  return list ? `${list}|${entry}` : entry;
}

// Remove the first entry matching id from a pipe-sep list.
export function removeSubagent(list: string, id: string): string {
  if (!list) return "";
  const target = sanitizeListToken(id);
  const entries = list.split("|");
  const filtered: string[] = [];
  let removed = false;
  for (const e of entries) {
    if (!removed && e.endsWith(`:${target}`)) {
      removed = true;
      continue;
    }
    filtered.push(e);
  }
  return filtered.join("|");
}

// Count entries in a pipe-sep list. Empty list = 0.
export function count(list: string): number {
  return list ? list.split("|").filter(Boolean).length : 0;
}

// --- Pure formatters ---

// Strip C0/C1 control bytes (ESC/NUL/BEL/TAB/CR/LF/...) and slice to `max`
// chars. Defaults to `…` (U+2026) ellipsis to match claude/opencode; codex
// historically used `...` (3 ASCII dots) — pass ellipsis explicitly to
// preserve that.
//
// `replace(/[\x00-\x1f\x7f]+/g, " ")` collapses runs of controls into a
// single space. This differs from a per-char replace (codex's prior
// `stripControls`) which would emit one space per control. For non-
// adversarial inputs (no embedded NUL/ESC sequences) the two are
// indistinguishable; codex's prior behavior on adversarial inputs converges
// to claude/opencode shape after migration. Documented as an intentional
// behavior unification — see plan Phase B.
const CONTROL_RUN_RE = /[\x00-\x1f\x7f]+/g;

// Counted in code points: String#slice counts UTF-16 units and would cut an
// emoji or CJK Ext-B character in half, leaving a lone surrogate that tmux
// draws as U+FFFD.
function capCodePoints(s: string, max: number, ellipsis: string): string {
  const cps = Array.from(s);
  return cps.length > max ? cps.slice(0, max).join("") + ellipsis : s;
}

export function truncate(raw: string, max: number, ellipsis = "…"): string {
  return capCodePoints(raw.replace(CONTROL_RUN_RE, " "), max, ellipsis);
}

// Sanitize + truncate a free-form prompt for safe rendering inside
// tmux-list-panes -F output. Strips control bytes, collapses internal runs
// of whitespace into a single space, trims, then slices to PROMPT_MAX_CHARS
// (override via opts.max). Threat model: a crafted prompt containing e.g.
// $'\x1b[2J' could otherwise clear the screen of whoever has Agentower open when tmux
// renders the option value.
export function maskPrompt(
  raw: unknown,
  opts: { max?: number; ellipsis?: string } = {},
): string {
  if (typeof raw !== "string" || raw.length === 0) return "";
  const max = opts.max ?? PROMPT_MAX_CHARS;
  const ellipsis = opts.ellipsis ?? "…";
  const flat = raw.replace(CONTROL_RUN_RE, " ").replace(/ {2,}/g, " ").trim();
  return capCodePoints(flat, max, ellipsis);
}

// Format a tool error string for @pane_last_tool_error. Mirrors claude's
// extractToolError logic without the response-shape branching — callers
// pass an already-extracted string.
export function formatToolError(
  message: string,
  opts: { max?: number; ellipsis?: string } = {},
): string {
  const max = opts.max ?? TOOL_ERROR_MAX_CHARS;
  const ellipsis = opts.ellipsis ?? "…";
  const stripped = message.replace(/^Error:\s*/, "");
  return truncate(stripped, max, ellipsis);
}

// --- Transition builders (composable Op[] producers) ---
//
// Builders are sized to the actual common-core observed in claude / codex /
// opencode eventToOps output (the Phase B.1 fixtures define the exact byte
// shape each builder must reproduce). selfHealOps stays per-writer (agent-
// name string is the only diff). PostToolUse-style "finish" ops are NOT
// shared because the agent-specific orderings diverge: codex inserts
// @pane_current_tool_use_id between current_tool and current_tool_subject,
// and orders @pane_last_edit_file BEFORE @pane_last_tool_error, while claude
// orders them in the opposite direction. A single builder that encodes both
// orderings is more parameter overhead than savings; each writer composes
// PostToolUse locally.

// `unsetOps(keys)` is the building block for full teardown / partial drain
// patterns (e.g. `unsetOps(ALL_PANE_OPTIONS_FOR_CLAUDE)` on SessionEnd or
// `unsetOps(STALE_AT_SESSION_START)` on SessionStart).
export function unsetOps(keys: readonly string[]): Op[] {
  return keys.map((key) => ({ kind: "unset" as const, key }));
}

export interface SessionStartBodyArgs {
  staleKeys: readonly string[]; // writer-specific: STALE_AT_SESSION_START
  nowSec: string;
}

// SessionStart common body (without selfHealOps prefix): unsets the writer's
// stale-key list, then sets @pane_status=idle and seeds @pane_last_activity_at.
// claude/codex SessionStart matches this shape exactly; opencode's
// session.created uses promptStartTrio + status="idle" instead.
export function sessionStartBody(args: SessionStartBodyArgs): Op[] {
  return [
    ...unsetOps(args.staleKeys),
    { kind: "set", key: "@pane_status", value: "idle" },
    { kind: "set", key: "@pane_last_activity_at", value: args.nowSec },
  ];
}

export interface PromptStartTrioArgs {
  nowSec: string;
}

// UserPromptSubmit / chat.message common ts trio: status=running +
// started_at + last_activity_at. Caller adds prompt set/unset and any
// agent-specific extras (e.g. claude's `unset @pane_main_stopped`) AFTER
// the trio, in the order the writer's existing fixture asserts.
export function promptStartTrio(args: PromptStartTrioArgs): Op[] {
  return [
    { kind: "set", key: "@pane_status", value: "running" },
    { kind: "set", key: "@pane_started_at", value: args.nowSec },
    { kind: "set", key: "@pane_last_activity_at", value: args.nowSec },
  ];
}

export interface ToolStartArgs {
  tool: string;
  subject?: string;
}

// PreToolUse / tool.execute.before common core: set @pane_current_tool,
// and set/unset @pane_current_tool_subject. Codex adds
// @pane_current_tool_use_id at the call site.
export function toolStartOps(args: ToolStartArgs): Op[] {
  const ops: Op[] = [
    { kind: "set", key: "@pane_current_tool", value: args.tool },
  ];
  if (args.subject) {
    ops.push({
      kind: "set",
      key: "@pane_current_tool_subject",
      value: args.subject,
    });
  } else {
    ops.push({ kind: "unset", key: "@pane_current_tool_subject" });
  }
  return ops;
}

/**
 * All ops as one tmux invocation. tmux ends a command at an argv element that
 * ends in `;`, so the separator is its own element and a value ending in `;`
 * (a prompt, a tool subject) has it escaped; unescaped, the old per-op `set`
 * silently dropped that character.
 */
export function chainSetArgs(pane: string, ops: Op[]): string[] {
  return ops.flatMap((op, i) => [
    ...(i === 0 ? [] : [";"]),
    ...(op.kind === "set"
      ? [
        "set",
        "-t",
        pane,
        "-p",
        op.key,
        op.value.endsWith(";") ? `${op.value.slice(0, -1)}\\;` : op.value,
      ]
      : ["set", "-t", pane, "-p", "-u", op.key]),
  ]);
}
