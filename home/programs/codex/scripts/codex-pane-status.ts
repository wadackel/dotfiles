#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null

// Bridges Codex CLI lifecycle hooks to tmux pane options for Agentower.
// Invoked as: codex-pane-status.ts <EventName>. Unknown events are no-op exit 0.

import { spawn } from "node:child_process";
import {
  appendFile,
  type FileHandle,
  mkdir,
  open,
  readFile,
  stat,
  writeFile,
} from "node:fs/promises";
import { constants } from "node:os";
import { text as stdinText } from "node:stream/consumers";
import { CodexPaneResolver } from "./codex-pane-target.ts";
import {
  labelFromWindowMinutes,
  USAGE_LABEL_RE,
  type UsageWindow,
  writeAgentUsage,
} from "../../tmux/shared/agent-usage.ts";
import { asksUser } from "../../tmux/shared/asks-user.ts";
import {
  ALL_PANE_OPTIONS_FOR_CODEX,
  CLAUDE_ONLY_KEYS,
  formatToolError,
  maskPrompt,
  type Op,
  type PaneOptionKey,
  promptStartTrio,
  SESSION_ID_RE,
  sessionStartBody,
  TOOL_SUBJECT_MAX_CHARS,
  toolStartOps,
  truncate,
  unsetOps,
} from "../../tmux/shared/pane-shared.ts";

export type SubagentMutation =
  | { action: "add"; type: string; id: string }
  | { action: "remove"; id: string };
type SubagentMutationOp = {
  kind: "set";
  key: "@pane_subagents";
  value: string;
  subagentMutation: SubagentMutation;
};
type ChildSessionStartOp = {
  kind: "set";
  key: "@pane_subagents";
  value: string;
  childSessionStart: { id: string; type: string; cwd: string; source: string };
};
type ParentStopOp = {
  kind: "set";
  key: "@pane_status";
  value: "idle";
  parentStop: { contextPct: string | null; asksUser: boolean };
};
export type PaneOp =
  | Op
  | SubagentMutationOp
  | ChildSessionStartOp
  | ParentStopOp;

type HookData = Record<string, unknown> & {
  hook_event_name?: string;
  session_id?: string;
  agent_id?: string;
  agent_type?: string;
  cwd?: string;
  prompt?: string;
  source?: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_use_id?: string;
  tool_response?: unknown;
  transcript_path?: string | null;
};

export interface PaneState {
  status: string;
  currentTool: string;
  currentToolUseId: string;
  agent: string;
  sessionId: string;
  subagents: string;
  mainStopped: boolean;
  lastActivityAt: string;
}

export type TmuxShowResult =
  | { ok: true; value: string }
  | { ok: false; stderr: string };

// codex-only resume path key set — no parallel concept in claude/opencode.
export const RESUME_TRANSIENT_KEYS = [
  "@pane_current_tool",
  "@pane_current_tool_use_id",
  "@pane_wait_reason",
  "@pane_main_stopped",
  "@pane_pending_subagent_notifications",
] as const satisfies readonly PaneOptionKey[];

// Derived (codex-shape) — diverges from claude's manually enumerated equivalent;
// not unified into pane-shared.ts (Intentional Convention: per-writer local).
// `.filter()` widens the readonly literal tuple back to a mutable string-element
// array, so `as const` is unavailable here. The explicit `as readonly
// PaneOptionKey[]` cast preserves the typo gate provided by the parent
// constant's `satisfies readonly PaneOptionKey[]`.
const STALE_AT_SESSION_START = ALL_PANE_OPTIONS_FOR_CODEX.filter((key) =>
  key !== "@pane_agent" && key !== "@pane_session_id" && key !== "@pane_cwd"
) as readonly PaneOptionKey[];

const TOKEN_TAIL_BYTES = 64 * 1024;
const LOG_MAX_LINES = 1000;
const TMUX_COORDINATION_TIMEOUT_MS = 2000;
const SUBAGENT_LOCK_PREFIX = "codex-pane-status-subagents";
const PENDING_SUBAGENT_NOTIFICATIONS_KEY =
  "@pane_pending_subagent_notifications";
export const CHILD_SESSION_START_FRESHNESS_SECONDS = 120;
const LOG_FILE = `${process.env.HOME ?? "."}/.codex/logs/codex-pane-status.log`;

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function sanitizeListToken(raw: string): string {
  return raw.replace(/[|:]/g, "-");
}

export function appendSubagent(
  list: string,
  type: string,
  id: string,
): string {
  const entry = `${sanitizeListToken(type)}:${sanitizeListToken(id)}`;
  if (list.split("|").filter(Boolean).includes(entry)) return list;
  return list ? `${list}|${entry}` : entry;
}

export function removeSubagent(list: string, id: string): string {
  if (!list) return "";
  const target = sanitizeListToken(id);
  const entries = list.split("|");
  const filtered: string[] = [];
  let removed = false;
  for (const entry of entries) {
    if (!removed && entry.endsWith(`:${target}`)) {
      removed = true;
      continue;
    }
    if (entry) filtered.push(entry);
  }
  return filtered.join("|");
}

export function countSubagents(list: string): number {
  return list.split("|").filter(Boolean).length;
}

function hasSubagent(list: string, id: string): boolean {
  const target = sanitizeListToken(id);
  return list.split("|").some((entry) => entry.endsWith(`:${target}`));
}

function parsePendingSubagentNotifications(raw: string): number {
  if (!/^\d+$/.test(raw)) return 0;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : 0;
}

export function incrementPendingSubagentNotifications(raw: string): string {
  return String(parsePendingSubagentNotifications(raw) + 1);
}

export function isMissingRequestedUserOption(
  stderr: string,
  key: string,
): boolean {
  return key.startsWith("@") && stderr.trim() === `invalid option: ${key}`;
}

export function normalizeMissingUserOption(
  result: TmuxShowResult,
  key: string,
): TmuxShowResult {
  if (!result.ok && isMissingRequestedUserOption(result.stderr, key)) {
    return { ok: true, value: "" };
  }
  return result;
}

export function shouldIncrementPendingSubagentNotification(
  mutation: SubagentMutation,
  ops: Op[],
): boolean {
  return mutation.action === "remove" && ops.length > 0;
}

export function subagentMutationOps(
  current: string,
  mutation: SubagentMutation,
  mainStopped: boolean,
  now: string = nowSec(),
): Op[] {
  const next = mutation.action === "add"
    ? appendSubagent(current, mutation.type, mutation.id)
    : removeSubagent(current, mutation.id);
  if (next === current) return [];

  const ops: Op[] = [
    next
      ? { kind: "set", key: "@pane_subagents", value: next }
      : { kind: "unset", key: "@pane_subagents" },
  ];
  if (mutation.action === "remove" && next === "" && mainStopped) {
    ops.push({ kind: "set", key: "@pane_status", value: "idle" });
    ops.push({ kind: "set", key: "@pane_last_activity_at", value: now });
    ops.push({ kind: "unset", key: "@pane_main_stopped" });
  }
  return ops;
}

export function parentStopOps(
  currentSubagents: string,
  contextPct: string | null,
  now: string = nowSec(),
  asks = false,
): Op[] {
  const recorded: Op[] = [
    { kind: "set", key: "@pane_last_activity_at", value: now },
    contextPct === null
      ? { kind: "unset", key: "@pane_context_used_pct" }
      : { kind: "set", key: "@pane_context_used_pct", value: contextPct },
  ];
  // Without @pane_main_stopped a child that ends later leaves the question.
  if (asks) {
    return [
      { kind: "set", key: "@pane_status", value: "waiting" },
      { kind: "set", key: "@pane_wait_reason", value: "question" },
      ...recorded,
      { kind: "unset", key: "@pane_main_stopped" },
    ];
  }
  if (countSubagents(currentSubagents) > 0) {
    return [
      { kind: "set", key: "@pane_main_stopped", value: "1" },
      ...recorded,
    ];
  }
  return [
    { kind: "set", key: "@pane_status", value: "idle" },
    ...recorded,
    { kind: "unset", key: "@pane_main_stopped" },
  ];
}

export function childSessionStartOps(
  latest: Pick<PaneState, "status" | "agent" | "sessionId" | "subagents">,
  child: { id: string; type: string; cwd: string; source: string },
  now: string = nowSec(),
): Op[] {
  const latestParentRunning = latest.status === "running" &&
    latest.agent === "codex" &&
    SESSION_ID_RE.test(latest.sessionId) &&
    child.id !== latest.sessionId;
  if (latestParentRunning) {
    return subagentMutationOps(
      latest.subagents,
      { action: "add", type: child.type, id: child.id },
      false,
      now,
    );
  }

  const sameCodexSession = latest.agent === "codex" &&
    latest.sessionId === child.id;
  const staleKeys = (child.source === "resume" && sameCodexSession)
    ? [...CLAUDE_ONLY_KEYS, ...RESUME_TRANSIENT_KEYS]
    : STALE_AT_SESSION_START;
  return [
    ...selfHealOps({ session_id: child.id, cwd: child.cwd }),
    ...sessionStartBody({ staleKeys, nowSec: now }),
  ];
}

const SUBJECT_EXTRACTORS: Record<
  string,
  (ti: Record<string, unknown>) => string
> = {
  Bash: (ti) => str(ti.command),
  Read: (ti) => str(ti.file_path).split("/").pop() ?? "",
  Grep: (ti) => str(ti.pattern),
  Glob: (ti) => str(ti.pattern),
  WebFetch: (ti) => {
    try {
      return new URL(str(ti.url)).host;
    } catch {
      return "";
    }
  },
};

export function extractToolSubject(
  toolName: string,
  toolInput: unknown,
): string {
  if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) {
    return "";
  }
  const ti = toolInput as Record<string, unknown>;
  const extractor = SUBJECT_EXTRACTORS[toolName];
  let subject = extractor ? extractor(ti) : "";
  if (!subject && toolName.startsWith("mcp__")) {
    const parts = toolName.split("__");
    if (parts.length >= 3) subject = `mcp: ${parts[1]}`;
  }
  return subject ? truncate(subject, TOOL_SUBJECT_MAX_CHARS, "...") : "";
}

export function extractEditFile(toolName: string, toolInput: unknown): string {
  if (toolName !== "Edit" && toolName !== "Write" && toolName !== "MultiEdit") {
    return "";
  }
  if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) {
    return "";
  }
  const filePath = (toolInput as Record<string, unknown>).file_path;
  // Strip C0/C1 control bytes — converges to the shared run-collapse behavior
  // (see pane-shared.ts:138-141 "intentional behavior unification" comment).
  // Adversarial inputs (embedded NUL/ESC) collapse runs to a single space
  // instead of one-space-per-byte; non-adversarial inputs are indistinguishable.
  return typeof filePath === "string"
    ? filePath.replace(/[\x00-\x1f\x7f]+/g, " ")
    : "";
}

export function selfHealOps(data: HookData): Op[] {
  const sid = str(data.session_id);
  if (!sid) return [];
  // Defense-in-depth path-traversal guard; mirrors claude/opencode + Agentower.
  if (!SESSION_ID_RE.test(sid)) return [];
  const ops: Op[] = [
    { kind: "set", key: "@pane_agent", value: "codex" },
    { kind: "set", key: "@pane_session_id", value: sid },
  ];
  const cwd = str(data.cwd);
  if (cwd) ops.push({ kind: "set", key: "@pane_cwd", value: cwd });
  return ops;
}

export function resumeOpsIfStuck(state: PaneState): Op[] {
  if (state.status !== "waiting") return [];
  return [
    { kind: "set", key: "@pane_status", value: "running" },
    { kind: "unset", key: "@pane_wait_reason" },
  ];
}

function parseUnixSeconds(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function hasFreshActivity(
  lastActivityAt: string,
  now: string = nowSec(),
): boolean {
  const last = parseUnixSeconds(lastActivityAt);
  const current = parseUnixSeconds(now);
  if (last === null || current === null) return false;
  return current >= last &&
    current - last <= CHILD_SESSION_START_FRESHNESS_SECONDS;
}

function classifyExplicitAgentRole(
  data: HookData,
): "child" | "main" | "unknown" {
  const agentType = str(data.agent_type).toLowerCase();
  if (agentType === "subagent" || agentType === "child") return "child";
  if (agentType === "main" || agentType === "parent") return "main";
  return "unknown";
}

export function isChildCodexEvent(
  data: HookData,
  state: PaneState,
  event: string = "",
): boolean {
  const sid = str(data.session_id);
  const knownChild = sid ? hasSubagent(state.subagents, sid) : false;
  const validDifferentSession = Boolean(
    sid &&
      SESSION_ID_RE.test(sid) &&
      state.agent === "codex" &&
      SESSION_ID_RE.test(state.sessionId) &&
      sid !== state.sessionId,
  );
  if (!validDifferentSession) return false;

  if (event === "SessionStart") {
    if (knownChild) return true;
    const explicitRole = classifyExplicitAgentRole(data);
    if (explicitRole === "child") return true;
    if (explicitRole === "main") return false;
    return state.status === "running" && hasFreshActivity(state.lastActivityAt);
  }

  if (
    event === "UserPromptSubmit" || event === "PreToolUse" ||
    event === "PostToolUse"
  ) {
    if (knownChild) {
      return state.status === "running" || state.status === "waiting" ||
        state.status === "error" || state.mainStopped;
    }
    return state.status === "running" && hasFreshActivity(state.lastActivityAt);
  }

  return knownChild &&
    (state.status === "running" || state.status === "waiting" ||
      state.status === "error" || state.mainStopped);
}

export function extractToolError(toolResponse: unknown): string | null {
  if (typeof toolResponse !== "string") return null;
  if (!toolResponse.startsWith("Error")) return null;
  // codex preserves 3-dot ellipsis at this site; formatToolError handles the
  // "Error: " prefix strip + truncate internally.
  return formatToolError(toolResponse, { ellipsis: "..." });
}

function numberAt(obj: unknown, key: string): number | null {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const v = (obj as Record<string, unknown>)[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function tokenCountPayload(
  payload: Record<string, unknown>,
): Record<string, unknown> | null {
  if (payload.type === "token_count") return payload;
  if (payload.type !== "event_msg") return null;
  const nested = payload.payload;
  if (!nested || typeof nested !== "object" || Array.isArray(nested)) {
    return null;
  }
  const nestedPayload = nested as Record<string, unknown>;
  return nestedPayload.type === "token_count" ? nestedPayload : null;
}

function currentContextTokens(info: Record<string, unknown>): number | null {
  const lastUsage = info.last_token_usage;
  const lastTotal = numberAt(lastUsage, "total_tokens");
  if (lastTotal !== null) return lastTotal;

  const lastInput = numberAt(lastUsage, "input_tokens");
  if (lastInput !== null) return lastInput;

  // Older fixtures / historical records may not have last_token_usage. The
  // cumulative total is only a fallback; using it for modern Codex records
  // makes long sessions pin to 100%.
  return numberAt(info.total_token_usage, "total_tokens");
}

export async function extractTokenPct(
  transcriptPath: string | null | undefined,
): Promise<number | null> {
  if (!transcriptPath) return null;
  let file: FileHandle | null = null;
  try {
    const info = await stat(transcriptPath);
    if (!info.isFile() || info.size <= 0) return null;
    const start = Math.max(0, info.size - TOKEN_TAIL_BYTES);
    const length = info.size - start;
    file = await open(transcriptPath, "r");
    const buf = new Uint8Array(length);
    const { bytesRead: read } = await file.read(buf, 0, length, start);
    if (read <= 0) return null;
    const text = new TextDecoder().decode(buf.subarray(0, read));
    for (const line of text.split("\n").reverse()) {
      if (!line.trim()) continue;
      try {
        const payload = JSON.parse(line) as Record<string, unknown>;
        const tokenPayload = tokenCountPayload(payload);
        if (tokenPayload === null) continue;
        const info = tokenPayload.info as Record<string, unknown> | undefined;
        const currentTokens = info ? currentContextTokens(info) : null;
        const contextWindow = numberAt(info, "model_context_window");
        if (
          currentTokens === null || contextWindow === null ||
          contextWindow <= 0
        ) {
          return null;
        }
        const pct = Math.round((currentTokens / contextWindow) * 100);
        return Math.max(0, Math.min(100, pct));
      } catch {
        // tolerate partial tail lines / malformed historical records
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    try {
      await file?.close();
    } catch {
      // ignore close failure in hook context
    }
  }
}

function rateLimitWindow(
  v: unknown,
  fallbackLabel: string,
): UsageWindow | null {
  const used = numberAt(v, "used_percent");
  const minutes = numberAt(v, "window_minutes");
  const resets = numberAt(v, "resets_at");
  if (used === null || resets === null) return null;
  const derived = minutes === null
    ? fallbackLabel
    : labelFromWindowMinutes(minutes);
  return {
    // A transcript carrying a nonsensical window_minutes (negative, fractional,
    // enormous) would derive a label the reader's schema rejects, and rejection
    // discards the whole file rather than the one window.
    label: USAGE_LABEL_RE.test(derived) ? derived : fallbackLabel,
    usedPct: Math.max(0, Math.min(100, Math.round(used))),
    resetsAt: resets,
  };
}

// The record's own timestamp, not the wall clock at publish time. A resumed
// session replays a tail that can be days old, and stamping it with `now`
// would make Agentower's staleness rule read it as current.
function recordedAtSec(payload: Record<string, unknown>): number | null {
  const ts = payload.timestamp;
  if (typeof ts !== "string") return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

// The tail scan duplicates extractTokenPct's rather than sharing it: that one
// is called from inside eventToOps, whose Op[] return shape 96 test assertions
// depend on, so widening it to carry rate limits would ripple through all of
// them. Re-reading 64KB costs about a millisecond against a 5s hook timeout.
export async function extractRateLimits(
  transcriptPath: string | null | undefined,
): Promise<{ windows: UsageWindow[]; recordedAt: number | null } | null> {
  if (!transcriptPath) return null;
  let file: FileHandle | null = null;
  try {
    const info = await stat(transcriptPath);
    if (!info.isFile() || info.size <= 0) return null;
    const start = Math.max(0, info.size - TOKEN_TAIL_BYTES);
    const length = info.size - start;
    file = await open(transcriptPath, "r");
    const buf = new Uint8Array(length);
    const { bytesRead: read } = await file.read(buf, 0, length, start);
    if (read <= 0) return null;
    const text = new TextDecoder().decode(buf.subarray(0, read));
    for (const line of text.split("\n").reverse()) {
      if (!line.trim()) continue;
      try {
        const payload = JSON.parse(line) as Record<string, unknown>;
        const tokenPayload = tokenCountPayload(payload);
        if (tokenPayload === null) continue;
        const limits = tokenPayload.rate_limits;
        if (!limits || typeof limits !== "object" || Array.isArray(limits)) {
          continue;
        }
        const l = limits as Record<string, unknown>;
        const windows = [
          rateLimitWindow(l.primary, "5h"),
          rateLimitWindow(l.secondary, "7d"),
        ].filter((w): w is UsageWindow => w !== null);
        // Stops here instead of scanning further back, unlike the missing-
        // rate_limits branch above: a record carrying rate_limits with no
        // usable window is malformed, and falling through would silently
        // substitute an older snapshot for it.
        if (windows.length === 0) return null;
        return { windows, recordedAt: recordedAtSec(payload) };
      } catch {
        // tolerate partial tail lines / malformed historical records
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    try {
      await file?.close();
    } catch {
      // ignore close failure in hook context
    }
  }
}

function nowSec(): string {
  return String(Math.floor(Date.now() / 1000));
}

export async function eventToOps(
  event: string,
  data: HookData,
  state: PaneState,
  role?: "main" | "child",
): Promise<PaneOp[]> {
  if (
    role === "child" ||
    (role === undefined && isChildCodexEvent(data, state, event))
  ) {
    const childId = str(data.session_id);
    const registerUnknownChild: PaneOp[] =
      !hasSubagent(state.subagents, childId)
        ? [{
          kind: "set" as const,
          key: "@pane_subagents" as const,
          value: childId,
          subagentMutation: {
            action: "add" as const,
            type: "Codex",
            id: childId,
          },
        }]
        : [];
    switch (event) {
      case "SessionStart": {
        if (role === "child") return registerUnknownChild;
        return [{
          kind: "set",
          key: "@pane_subagents",
          value: childId,
          childSessionStart: {
            id: childId,
            type: "Codex",
            cwd: str(data.cwd),
            source: str(data.source),
          },
        }];
      }

      case "Stop":
      case "Interrupt": {
        return [{
          kind: "set",
          key: "@pane_subagents",
          value: childId,
          subagentMutation: { action: "remove", id: childId },
        }];
      }

      case "PreToolUse": {
        const toolName = str(data.tool_name);
        if (!toolName) return registerUnknownChild;
        const subject = extractToolSubject(toolName, data.tool_input);
        const ops: PaneOp[] = [
          ...registerUnknownChild,
          ...toolStartOps({ tool: toolName, subject: subject || undefined }),
        ];
        const toolUseId = str(data.tool_use_id);
        ops.push(
          toolUseId
            ? {
              kind: "set",
              key: "@pane_current_tool_use_id",
              value: toolUseId,
            }
            : { kind: "unset", key: "@pane_current_tool_use_id" },
        );
        return ops;
      }

      case "PostToolUse": {
        const toolName = str(data.tool_name);
        const now = nowSec();
        const ops: PaneOp[] = [
          ...registerUnknownChild,
          { kind: "set", key: "@pane_last_activity_at", value: now },
        ];
        if (!toolName) return ops;
        const toolUseId = str(data.tool_use_id);
        if (toolUseId && toolUseId === state.currentToolUseId) {
          ops.push({ kind: "unset", key: "@pane_current_tool" });
          ops.push({ kind: "unset", key: "@pane_current_tool_use_id" });
          ops.push({ kind: "unset", key: "@pane_current_tool_subject" });
        }
        ops.push({ kind: "set", key: "@pane_last_tool", value: toolName });
        const subject = extractToolSubject(toolName, data.tool_input);
        ops.push(
          subject
            ? { kind: "set", key: "@pane_last_tool_subject", value: subject }
            : { kind: "unset", key: "@pane_last_tool_subject" },
        );
        const editFile = extractEditFile(toolName, data.tool_input);
        ops.push(
          editFile
            ? { kind: "set", key: "@pane_last_edit_file", value: editFile }
            : { kind: "unset", key: "@pane_last_edit_file" },
        );
        const error = extractToolError(data.tool_response);
        ops.push(
          error
            ? { kind: "set", key: "@pane_last_tool_error", value: error }
            : { kind: "unset", key: "@pane_last_tool_error" },
        );
        return ops;
      }

      case "PermissionRequest":
        return [];

      case "UserPromptSubmit":
        return registerUnknownChild;

      default:
        return [];
    }
  }

  const body: PaneOp[] = [];

  switch (event) {
    case "SessionStart": {
      const source = str(data.source);
      const sameCodexSession = state.agent === "codex" &&
        state.sessionId === str(data.session_id);
      // Resume path drops claude-attributed + transient state; fresh path
      // drops the full STALE list. Both paths share the status=idle +
      // last_activity_at tail via sessionStartBody.
      const staleKeys = (source === "resume" && sameCodexSession)
        ? [...CLAUDE_ONLY_KEYS, ...RESUME_TRANSIENT_KEYS]
        : STALE_AT_SESSION_START;
      body.push(...sessionStartBody({ staleKeys, nowSec: nowSec() }));
      break;
    }

    case "UserPromptSubmit": {
      // codex preserves 3-dot ellipsis (`...`) — pane-shared default is `…`.
      // See pane-shared.ts:131-132 for the documented intent.
      const prompt = maskPrompt(data.prompt, { ellipsis: "..." });
      body.push(...promptStartTrio({ nowSec: nowSec() }));
      body.push(
        prompt
          ? { kind: "set", key: "@pane_prompt", value: prompt }
          : { kind: "unset", key: "@pane_prompt" },
      );
      body.push({ kind: "unset", key: "@pane_main_stopped" });
      break;
    }

    case "PreToolUse": {
      const toolName = str(data.tool_name);
      if (!toolName) return [];
      const subject = extractToolSubject(toolName, data.tool_input);
      body.push(...resumeOpsIfStuck(state));
      body.push(
        ...toolStartOps({ tool: toolName, subject: subject || undefined }),
      );
      const toolUseId = str(data.tool_use_id);
      if (toolUseId) {
        body.push({
          kind: "set",
          key: "@pane_current_tool_use_id",
          value: toolUseId,
        });
      } else {
        body.push({ kind: "unset", key: "@pane_current_tool_use_id" });
      }
      break;
    }

    case "PostToolUse": {
      const toolName = str(data.tool_name);
      const now = nowSec();
      body.push(...resumeOpsIfStuck(state));
      body.push({ kind: "set", key: "@pane_last_activity_at", value: now });
      if (!toolName) break;
      const toolUseId = str(data.tool_use_id);
      if (toolUseId && toolUseId === state.currentToolUseId) {
        body.push({ kind: "unset", key: "@pane_current_tool" });
        body.push({ kind: "unset", key: "@pane_current_tool_use_id" });
        body.push({ kind: "unset", key: "@pane_current_tool_subject" });
      }
      body.push({ kind: "set", key: "@pane_last_tool", value: toolName });
      const subject = extractToolSubject(toolName, data.tool_input);
      body.push(
        subject
          ? { kind: "set", key: "@pane_last_tool_subject", value: subject }
          : { kind: "unset", key: "@pane_last_tool_subject" },
      );
      const editFile = extractEditFile(toolName, data.tool_input);
      body.push(
        editFile
          ? { kind: "set", key: "@pane_last_edit_file", value: editFile }
          : { kind: "unset", key: "@pane_last_edit_file" },
      );
      const error = extractToolError(data.tool_response);
      body.push(
        error
          ? { kind: "set", key: "@pane_last_tool_error", value: error }
          : { kind: "unset", key: "@pane_last_tool_error" },
      );
      break;
    }

    // Stop does not fire when Escape ends the turn.
    case "Stop":
    case "Interrupt": {
      const pct = await extractTokenPct(
        typeof data.transcript_path === "string" ? data.transcript_path : null,
      );
      body.push({
        kind: "set",
        key: "@pane_status",
        value: "idle",
        parentStop: {
          contextPct: pct === null ? null : String(pct),
          asksUser: asksUser(str(data.last_assistant_message)),
        },
      });
      if (event === "Interrupt") {
        body.push(...unsetOps(["@pane_wait_reason", "@pane_current_tool"]));
      }
      break;
    }

    case "PermissionRequest": {
      body.push({ kind: "set", key: "@pane_status", value: "waiting" });
      body.push({ kind: "set", key: "@pane_wait_reason", value: "permission" });
      break;
    }

    default:
      return [];
  }

  if (
    event === "UserPromptSubmit" || event === "PreToolUse" ||
    event === "PostToolUse"
  ) {
    const pct = await extractTokenPct(
      typeof data.transcript_path === "string" ? data.transcript_path : null,
    );
    if (pct !== null) {
      body.push({
        kind: "set",
        key: "@pane_context_used_pct",
        value: String(pct),
      });
    }
  }

  return [...selfHealOps(data), ...body];
}

export async function resolvedEventToOps(
  event: string,
  data: HookData,
  state: PaneState,
  displayedSessionId: string,
): Promise<PaneOp[]> {
  if (
    ![
      "SessionStart",
      "UserPromptSubmit",
      "PreToolUse",
      "PostToolUse",
      "Stop",
      "Interrupt",
      "PermissionRequest",
    ].includes(event)
  ) return [];
  const sameSession = state.agent === "codex" &&
    state.sessionId === displayedSessionId;
  if (str(data.session_id) !== displayedSessionId) {
    return sameSession ? await eventToOps(event, data, state, "child") : [];
  }
  // Async startup can arrive after a prompt or tool has already initialized the pane.
  if (event === "SessionStart" && sameSession) return [];
  const initial = !sameSession && event !== "SessionStart"
    ? await eventToOps("SessionStart", data, state, "main")
    : [];
  return [...initial, ...await eventToOps(event, data, state, "main")];
}

export async function commandOutput(
  cmd: string,
  args: string[],
  options: {
    stdout: "piped" | "null";
    stderr: "piped" | "null";
    timeoutMs?: number;
  },
): Promise<{ code: number; stdout: string; stderr: string }> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const child = spawn(cmd, args, {
      stdio: [
        "ignore",
        options.stdout === "piped" ? "pipe" : "ignore",
        options.stderr === "piped" ? "pipe" : "ignore",
      ],
    });
    const output = new Promise<
      { code: number; stdout: Buffer; stderr: Buffer }
    >((resolve, reject) => {
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
      child.on("error", reject);
      child.on("close", (code, signal) =>
        resolve({
          code: code ?? 128 + (signal ? constants.signals[signal] : 0),
          stdout: Buffer.concat(out),
          stderr: Buffer.concat(err),
        }));
    });
    const result = options.timeoutMs === undefined
      ? await output
      : await Promise.race([
        output,
        new Promise<"timeout">((resolve) => {
          timeout = setTimeout(() => resolve("timeout"), options.timeoutMs);
        }),
      ]);
    if (result === "timeout") {
      try {
        child.kill("SIGKILL");
      } catch {
        // process may have exited between the timer and kill
      }
      await output.catch(() => undefined);
      return {
        code: 124,
        stdout: "",
        stderr: `timeout after ${options.timeoutMs}ms`,
      };
    }
    return {
      code: result.code,
      stdout: options.stdout === "piped"
        ? new TextDecoder().decode(result.stdout).trim()
        : "",
      stderr: options.stderr === "piped"
        ? new TextDecoder().decode(result.stderr).trim()
        : "",
    };
  } catch (err) {
    return { code: 127, stdout: "", stderr: String(err) };
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

async function tmuxRun(
  args: string[],
): Promise<{ code: number; stderr: string }> {
  const result = await commandOutput("tmux", ["-L", "default", ...args], {
    stdout: "null",
    stderr: "piped",
    timeoutMs: TMUX_COORDINATION_TIMEOUT_MS,
  });
  return { code: result.code, stderr: result.stderr };
}

function subagentLockName(pane: string): string {
  return `${SUBAGENT_LOCK_PREFIX}-${pane.replace(/[^A-Za-z0-9_.-]/g, "-")}`;
}

async function tmuxShow(
  pane: string,
  key: string,
): Promise<TmuxShowResult> {
  const result = await commandOutput("tmux", [
    "-L",
    "default",
    "show",
    "-t",
    pane,
    "-pv",
    key,
  ], {
    stdout: "piped",
    stderr: "piped",
    timeoutMs: TMUX_COORDINATION_TIMEOUT_MS,
  });
  return result.code === 0
    ? { ok: true, value: result.stdout }
    : { ok: false, stderr: result.stderr };
}

async function tmuxShowOptionalUserOption(
  pane: string,
  key: string,
): Promise<TmuxShowResult> {
  return normalizeMissingUserOption(await tmuxShow(pane, key), key);
}

async function tmuxShowValue(pane: string, key: string): Promise<string> {
  const result = await tmuxShow(pane, key);
  return result.ok ? result.value : "";
}

async function readPaneState(pane: string): Promise<PaneState> {
  const [
    status,
    currentTool,
    currentToolUseId,
    agent,
    sessionId,
    subagents,
    mainStopped,
    lastActivityAt,
  ] = await Promise.all([
    tmuxShowValue(pane, "@pane_status"),
    tmuxShowValue(pane, "@pane_current_tool"),
    tmuxShowValue(pane, "@pane_current_tool_use_id"),
    tmuxShowValue(pane, "@pane_agent"),
    tmuxShowValue(pane, "@pane_session_id"),
    tmuxShowValue(pane, "@pane_subagents"),
    tmuxShowValue(pane, "@pane_main_stopped"),
    tmuxShowValue(pane, "@pane_last_activity_at"),
  ]);
  return {
    status,
    currentTool,
    currentToolUseId,
    agent,
    sessionId,
    subagents,
    mainStopped: mainStopped === "1",
    lastActivityAt,
  };
}

async function applyRegularOp(pane: string, op: Op): Promise<boolean> {
  const value = op.kind === "set" ? op.value : "";
  const args = op.kind === "set"
    ? ["set", "-t", pane, "-p", op.key, value]
    : ["set", "-t", pane, "-p", "-u", op.key];
  const { code, stderr } = await tmuxRun(args);
  if (code !== 0) {
    console.error(`codex-pane-status: tmux set ${op.key} failed: ${stderr}`);
    return false;
  }
  return true;
}

async function applySubagentMutation(
  pane: string,
  op: SubagentMutationOp,
): Promise<void> {
  const lockName = subagentLockName(pane);
  const lock = await tmuxRun(["wait-for", "-L", lockName]);
  if (lock.code !== 0) {
    console.error(
      `codex-pane-status: tmux wait-for lock failed: ${lock.stderr}`,
    );
    return;
  }
  try {
    const current = await tmuxShowOptionalUserOption(pane, op.key);
    const mainStopped = await tmuxShowOptionalUserOption(
      pane,
      "@pane_main_stopped",
    );
    if (!current.ok || !mainStopped.ok) {
      let stderr = "";
      if (!current.ok) {
        stderr = current.stderr;
      } else if (!mainStopped.ok) {
        stderr = mainStopped.stderr;
      }
      console.error(`codex-pane-status: tmux show failed: ${stderr}`);
      return;
    }
    const ops = subagentMutationOps(
      current.value,
      op.subagentMutation,
      mainStopped.value === "1",
    );
    let appliedRemoval = false;
    for (const nextOp of ops) {
      const applied = await applyRegularOp(pane, nextOp);
      if (nextOp.key === "@pane_subagents") appliedRemoval = applied;
    }
    if (
      appliedRemoval &&
      shouldIncrementPendingSubagentNotification(op.subagentMutation, ops)
    ) {
      const pending = await tmuxShowOptionalUserOption(
        pane,
        PENDING_SUBAGENT_NOTIFICATIONS_KEY,
      );
      if (!pending.ok) {
        console.error(`codex-pane-status: tmux show failed: ${pending.stderr}`);
        return;
      }
      await applyRegularOp(pane, {
        kind: "set",
        key: PENDING_SUBAGENT_NOTIFICATIONS_KEY,
        value: incrementPendingSubagentNotifications(pending.value),
      });
    }
  } finally {
    const unlock = await tmuxRun(["wait-for", "-U", lockName]);
    if (unlock.code !== 0) {
      console.error(
        `codex-pane-status: tmux wait-for unlock failed: ${unlock.stderr}`,
      );
    }
  }
}

async function applyChildSessionStart(
  pane: string,
  op: ChildSessionStartOp,
): Promise<void> {
  const lockName = subagentLockName(pane);
  const lock = await tmuxRun(["wait-for", "-L", lockName]);
  if (lock.code !== 0) {
    console.error(
      `codex-pane-status: tmux wait-for lock failed: ${lock.stderr}`,
    );
    return;
  }
  try {
    const [status, agent, sessionId, subagents] = await Promise.all([
      tmuxShow(pane, "@pane_status"),
      tmuxShow(pane, "@pane_agent"),
      tmuxShow(pane, "@pane_session_id"),
      tmuxShowOptionalUserOption(pane, "@pane_subagents"),
    ]);
    if (!status.ok || !agent.ok || !sessionId.ok || !subagents.ok) {
      const failed = [status, agent, sessionId, subagents].find((r) => !r.ok);
      console.error(
        `codex-pane-status: tmux show failed: ${
          failed && !failed.ok ? failed.stderr : ""
        }`,
      );
      return;
    }
    const ops = childSessionStartOps(
      {
        status: status.value,
        agent: agent.value,
        sessionId: sessionId.value,
        subagents: subagents.value,
      },
      op.childSessionStart,
    );
    for (const nextOp of ops) await applyRegularOp(pane, nextOp);
  } finally {
    const unlock = await tmuxRun(["wait-for", "-U", lockName]);
    if (unlock.code !== 0) {
      console.error(
        `codex-pane-status: tmux wait-for unlock failed: ${unlock.stderr}`,
      );
    }
  }
}

async function applyParentStop(pane: string, op: ParentStopOp): Promise<void> {
  const lockName = subagentLockName(pane);
  const lock = await tmuxRun(["wait-for", "-L", lockName]);
  if (lock.code !== 0) {
    console.error(
      `codex-pane-status: tmux wait-for lock failed: ${lock.stderr}`,
    );
    return;
  }
  try {
    const current = await tmuxShowOptionalUserOption(pane, "@pane_subagents");
    if (!current.ok) {
      console.error(`codex-pane-status: tmux show failed: ${current.stderr}`);
      return;
    }
    const ops = parentStopOps(
      current.value,
      op.parentStop.contextPct,
      nowSec(),
      op.parentStop.asksUser,
    );
    for (const nextOp of ops) await applyRegularOp(pane, nextOp);
  } finally {
    const unlock = await tmuxRun(["wait-for", "-U", lockName]);
    if (unlock.code !== 0) {
      console.error(
        `codex-pane-status: tmux wait-for unlock failed: ${unlock.stderr}`,
      );
    }
  }
}

async function applyOp(pane: string, op: PaneOp): Promise<void> {
  if (op.kind === "set" && "childSessionStart" in op) {
    await applyChildSessionStart(pane, op);
    return;
  }
  if (op.kind === "set" && "subagentMutation" in op) {
    await applySubagentMutation(pane, op);
    return;
  }
  if (op.kind === "set" && "parentStop" in op) {
    await applyParentStop(pane, op);
    return;
  }
  await applyRegularOp(pane, op);
}

export interface RunLog {
  ts: string;
  argv_event: string;
  stdin_event: string | null;
  session_id: string | null;
  tmux_pane: string | null;
  cwd: string | null;
  pre_state: PaneState | null;
  ops: Array<{ kind: "set" | "unset"; key: string }>;
  early_exit: string | null;
  stdin_event_mismatch: boolean;
}

export function buildRunLog(args: {
  event: string;
  data: HookData;
  pane: string | null;
  state: PaneState | null;
  ops: Op[];
  earlyExit: string | null;
  stdinEventMismatch: boolean;
  now?: Date;
}): RunLog {
  return {
    ts: (args.now ?? new Date()).toISOString(),
    argv_event: args.event,
    stdin_event: str(args.data.hook_event_name) || null,
    session_id: str(args.data.session_id) || null,
    tmux_pane: args.pane,
    cwd: str(args.data.cwd) || null,
    pre_state: args.state,
    ops: args.ops.map((op) => ({ kind: op.kind, key: op.key })),
    early_exit: args.earlyExit,
    stdin_event_mismatch: args.stdinEventMismatch,
  };
}

async function appendRunLog(record: RunLog): Promise<void> {
  try {
    await mkdir(`${process.env.HOME ?? "."}/.codex/logs`, {
      recursive: true,
    });
    try {
      const content = await readFile(LOG_FILE, "utf8");
      const lines = content.split("\n");
      if (lines.length > LOG_MAX_LINES) {
        await writeFile(
          LOG_FILE,
          lines.slice(-LOG_MAX_LINES).join("\n"),
        );
      }
    } catch {
      // no log yet
    }
    await appendFile(LOG_FILE, JSON.stringify(record) + "\n");
  } catch {
    // Agentower state is more important than diagnostics
  }
}

// Absent rate limits leave the previous file untouched rather than clearing it:
// a 64KB tail that happens to contain no token_count says nothing about the
// account, and Agentower would rather show a stale number with its age than
// drop the segment entirely.
async function publishRateLimits(data: HookData): Promise<void> {
  const home = process.env.HOME;
  if (!home) return;
  const transcript = typeof data.transcript_path === "string"
    ? data.transcript_path
    : null;
  const result = await extractRateLimits(transcript);
  if (result === null) return;
  try {
    await writeAgentUsage(home, "codex", {
      agent: "codex",
      updatedAt: result.recordedAt ?? Math.floor(Date.now() / 1000),
      windows: result.windows,
    });
  } catch {
    // hook stderr goes unread; the next event retries anyway
  }
}

async function main(): Promise<void> {
  const event = process.argv.slice(2)[0] ?? "";
  if (!event) {
    await appendRunLog(buildRunLog({
      event,
      data: {},
      pane: process.env.TMUX_PANE ?? null,
      state: null,
      ops: [],
      earlyExit: "no-event",
      stdinEventMismatch: false,
    }));
    return;
  }

  let data: HookData = {};
  const raw = await stdinText(process.stdin);
  if (raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as HookData;
      }
    } catch {
      console.error("codex-pane-status: failed to parse stdin JSON");
      await appendRunLog(buildRunLog({
        event,
        data,
        pane: null,
        state: null,
        ops: [],
        earlyExit: "json-parse-error",
        stdinEventMismatch: false,
      }));
      return;
    }
  }

  const stdinEvent = str(data.hook_event_name);
  const mismatch = Boolean(stdinEvent && stdinEvent !== event);
  if (stdinEvent && stdinEvent !== event) {
    console.error(
      `codex-pane-status: argv event (${event}) != stdin event (${stdinEvent}); using argv`,
    );
  }

  const resolver = new CodexPaneResolver({
    codexHome: `${process.env.HOME}/.codex`,
  });
  const sessionId = str(data.session_id);
  const deadline = Date.now() + (event === "SessionStart" ? 2000 : 0);
  let resolution = await resolver.resolve(sessionId);
  while (
    resolution.targets.length === 0 &&
    resolution.reason === "no-matching-pane" && Date.now() < deadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    resolution = await resolver.resolve(sessionId);
  }
  if (resolution.targets.length === 0) {
    await appendRunLog(buildRunLog({
      event,
      data,
      pane: null,
      state: null,
      ops: [],
      earlyExit: resolution.reason,
      stdinEventMismatch: mismatch,
    }));
  }
  for (const target of resolution.targets) {
    const pane = target.paneId;
    const lockName = `codex-pane-status-event-${pane.slice(1)}`;
    const lock = await tmuxRun(["wait-for", "-L", lockName]);
    if (lock.code !== 0) {
      await appendRunLog(
        buildRunLog({
          event,
          data,
          pane,
          state: null,
          ops: [],
          earlyExit: "event-lock-failed",
          stdinEventMismatch: mismatch,
        }),
      );
      continue;
    }
    try {
      const state = await readPaneState(pane);
      const ops = target.source === "direct"
        ? await eventToOps(event, data, state)
        : await resolvedEventToOps(event, data, state, target.sessionId);
      if (!await resolver.isCurrent(target, sessionId)) {
        await appendRunLog(
          buildRunLog({
            event,
            data,
            pane,
            state,
            ops: [],
            earlyExit: "target-changed",
            stdinEventMismatch: mismatch,
          }),
        );
        continue;
      }
      for (const op of ops) await applyOp(pane, op);
      await appendRunLog(
        buildRunLog({
          event,
          data,
          pane,
          state,
          ops,
          earlyExit: ops.length ? null : "no-ops",
          stdinEventMismatch: mismatch,
        }),
      );
    } finally {
      await tmuxRun(["wait-for", "-U", lockName]);
    }
  }
  await publishRateLimits(data);
}

if (import.meta.main) {
  await main();
}
