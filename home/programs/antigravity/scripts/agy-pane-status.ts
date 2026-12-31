#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null

// Bridges Antigravity CLI (agy) hook events → tmux pane options read by
// Agentower (pane_row.ts:TMUX_FORMAT). ../default.nix registers it in
// ~/.gemini/config/hooks.json, invoked as: agy-pane-status.ts <EventName>.
//
// Prints nothing on stdout: on agy 1.5.21 a PreToolUse hook that prints `{}`
// denies the tool call, while empty output leaves the normal permission checks.
//
// Every run appends one JSONL record (event, early exit, keys written, lock)
// to ~/.gemini/antigravity-cli/logs/agy-pane-status.log, without prompt text
// or tool arguments.
//
// agy has no hook for a permission prompt, so such a pane stays `running`; its
// SessionStart fires with the first prompt, not at launch; and it has no exit
// hook, so an exited pane leaves the list through isLivePaneCommand alone.

import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { text } from "node:stream/consumers";
import { basename, isAbsolute, join } from "node:path";
import { run } from "../../agents/lib/proc.ts";
import { isEmbedded } from "../../tmux/shared/agent-presence.ts";
import { asksUser } from "../../tmux/shared/asks-user.ts";
import {
  appendJsonlLog,
  lockAndShowOptions,
  type LockResult,
  parseShowOptions,
  processTableParents,
  unlockArgs,
} from "../../tmux/shared/pane-writer-io.ts";
import {
  ALL_PANE_OPTIONS_FOR_AGY,
  ALL_PANE_OPTIONS_FOR_CLAUDE,
  ALL_PANE_OPTIONS_FOR_CODEX,
  appendSubagent,
  chainSetArgs,
  count,
  formatToolError,
  maskPrompt,
  type Op,
  promptStartTrio,
  removeSubagent,
  SESSION_ID_RE,
  sessionStartBody,
  TOOL_SUBJECT_MAX_CHARS,
  toolStartOps,
  truncate,
  unsetOps,
} from "../../tmux/shared/pane-shared.ts";

export type HookData = Record<string, unknown>;

export interface PaneState {
  status: string;
  currentTool: string;
  subagents: string;
}

// What the hook read from the conversation's transcript_full.jsonl. null
// where it was not read or could not be.
export interface TranscriptFacts {
  // PreInvocation: whether the step that started this invocation is the
  // user's prompt, rather than a finished background task or a message.
  userPrompt: boolean | null;
  // Stop: background commands started and not yet reported back.
  openShells: number | null;
  // Stop: the text of the conversation's last model response.
  lastResponse: string;
}

export const NO_FACTS: TranscriptFacts = {
  userPrompt: null,
  openShells: null,
  lastResponse: "",
};

const PANE_ID_RE = /^%\d+$/;
const LOCK_KEY = "@agy_pane_status_lock";
const LOG_LABEL = "agy-pane-status";

// Every key another agent may have left on a reused pane, plus our own, so a
// new conversation starts from a clean row.
const STALE_AT_SESSION_START = [
  ...new Set<string>([
    ...ALL_PANE_OPTIONS_FOR_CLAUDE,
    ...ALL_PANE_OPTIONS_FOR_CODEX,
    ...ALL_PANE_OPTIONS_FOR_AGY,
  ]),
].filter((key) =>
  key !== "@pane_agent" && key !== "@pane_session_id" && key !== "@pane_cwd"
);

const ERROR_REASONS = new Set([
  "ERROR",
  "MAX_TOKEN_BUDGET_EXCEEDED",
  "MAX_INVOCATIONS",
  "MAX_FORCED_INVOCATIONS",
]);

// Tools that wait for the user until their PostToolUse.
const WAIT_TOOLS: Record<string, string> = {
  ask_question: "question",
  exit_plan_mode: "plan review",
};

const EDIT_TOOLS = new Set(["write_file", "edit_file"]);

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function record(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v)
    ? v as Record<string, unknown>
    : {};
}

function nowSec(): string {
  return String(Math.floor(Date.now() / 1000));
}

function stripControls(raw: string): string {
  return raw.replace(/[\x00-\x1f\x7f]/g, " ");
}

// Subagents fire the same hooks under the parent's pane; from agy 1.5.22 on
// they carry the root conversation's id, which tells them apart.
export function isSubagentEvent(data: HookData): boolean {
  const root = str(data.rootConversationId);
  return root !== "" && root !== str(data.conversationId);
}

// --- Tool subject ---

const PATH_ARGS = [
  "Path",
  "AbsolutePath",
  "TargetFile",
  "File",
  "DirectoryPath",
];

function urlHost(raw: string): string {
  try {
    return new URL(raw).host || raw;
  } catch {
    return raw;
  }
}

export function extractToolSubject(tool: string, args: unknown): string {
  const a = record(args);
  const subject = (() => {
    if (tool === "invoke_subagent") {
      const type = str(a.TypeName);
      const role = str(a.Role);
      return type && role ? `${type}/${role}` : type || role;
    }
    if (tool.startsWith("mcp__")) {
      const server = tool.split("__")[1];
      return server ? `mcp: ${server}` : "";
    }
    const command = str(a.CommandLine).split("\n")[0].trim();
    if (command) return command;
    for (const key of PATH_ARGS) {
      const path = str(a[key]);
      if (path) return basename(path);
    }
    if (str(a.Url)) return urlHost(str(a.Url));
    return str(a.Query);
  })();
  return truncate(subject, TOOL_SUBJECT_MAX_CHARS);
}

// --- Transcript ---

interface Step {
  index: number;
  type: string;
  status: string;
  content: string;
  toolCalls: { name: string; args: Record<string, unknown> }[];
}

export function parseTranscript(raw: string): Step[] {
  const steps: Step[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const s = record(JSON.parse(line));
      if (typeof s.step_index !== "number") continue;
      const calls = Array.isArray(s.tool_calls) ? s.tool_calls : [];
      steps.push({
        index: s.step_index,
        type: str(s.type),
        status: str(s.status),
        content: str(s.content),
        toolCalls: calls.map((c) => ({
          name: str(record(c).name),
          args: record(record(c).args),
        })),
      });
    } catch {
      // A line cut by a concurrent write.
    }
  }
  return steps;
}

// On agy 1.5.29 PreInvocation's initialNumSteps counts the user's prompt
// when one starts the turn, and leaves out the system message that a
// finished background task or a subagent's message adds (observed: 1 with
// step 0 the prompt, 5 with step 4 the last model response).
export function startedByUser(
  steps: readonly Step[],
  initialNumSteps: unknown,
): boolean | null {
  if (typeof initialNumSteps !== "number" || initialNumSteps < 1) return null;
  const step = steps.find((s) => s.index === initialNumSteps - 1);
  return step ? step.type === "USER_INPUT" : null;
}

const TASK_STARTED_RE =
  /^Tool is running as a background task with task id: (\S+)$/m;
// "Background command is still running after …" comes from the same sender
// and ends nothing.
const TASK_ENDED_RE = /Task id "([^"]+)" (?:finished|was canceled)/g;

// A background task's step follows the model response that called it, one
// step per tool call in order (81 of 81 tasks in the transcripts on disk).
function callOf(
  steps: readonly Step[],
  at: number,
): Step["toolCalls"][number] | null {
  for (let i = at - 1; i >= 0; i--) {
    if (steps[i].type !== "PLANNER_RESPONSE") continue;
    return steps[i].toolCalls[steps[at].index - steps[i].index - 1] ?? null;
  }
  return null;
}

// Commands only: a `schedule` timer runs as a task too, and its end comes
// as the timer's own prompt; an IsDaemon command is left running on purpose.
export function openShellCount(steps: readonly Step[]): number {
  const ended = new Set<string>();
  for (const s of steps) {
    if (s.type !== "SYSTEM_MESSAGE") continue;
    for (const m of s.content.matchAll(TASK_ENDED_RE)) ended.add(m[1]);
  }
  const open = new Set<string>();
  steps.forEach((s, i) => {
    if (s.type !== "GENERIC" || s.status !== "RUNNING") return;
    const id = TASK_STARTED_RE.exec(s.content)?.[1];
    if (!id || ended.has(id)) return;
    const call = callOf(steps, i);
    const counted = call
      ? call.name === "run_command" && call.args.IsDaemon !== true
      : !/^Task Description: Timer:/m.test(s.content);
    if (counted) open.add(id);
  });
  return open.size;
}

export function lastResponse(steps: readonly Step[]): string {
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i].type === "PLANNER_RESPONSE") return steps[i].content;
  }
  return "";
}

async function readTranscript(data: HookData): Promise<Step[] | null> {
  const path = str(data.transcriptPath);
  if (!isAbsolute(path)) return null;
  try {
    return parseTranscript(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

// Read only for the two events that need it, so a tool event costs no file
// read.
export async function transcriptFacts(
  event: string,
  data: HookData,
): Promise<TranscriptFacts> {
  if (isSubagentEvent(data)) return NO_FACTS;
  const wanted = (event === "PreInvocation" && data.invocationNum === 0) ||
    (event === "Stop" && !ERROR_REASONS.has(str(data.terminationReason)) &&
      data.fullyIdle === false);
  if (!wanted) return NO_FACTS;
  const steps = await readTranscript(data);
  if (!steps) return NO_FACTS;
  if (event === "PreInvocation") {
    return {
      ...NO_FACTS,
      userPrompt: startedByUser(steps, data.initialNumSteps),
    };
  }
  return {
    userPrompt: null,
    openShells: openShellCount(steps),
    lastResponse: lastResponse(steps),
  };
}

// --- Decisions ---

export function backgroundLabel(shells: number | null, agents: number): string {
  const parts: string[] = [];
  if (shells) parts.push(`shell ${shells}`);
  if (agents) parts.push(`agent ${agents}`);
  return parts.length ? parts.join(" · ") : "background";
}

// The id agy gives the subagent, from invoke_subagent's result.
function createdSubagentId(result: unknown): string {
  const id = /"conversationId":\s*"([^"]+)"/.exec(str(result))?.[1] ?? "";
  return SESSION_ID_RE.test(id) ? id : "";
}

// Without a usable id nothing is written: the pane would read as agy while
// keeping a previous agent's session id, which restore would then resume.
export function selfHealOps(data: HookData): Op[] {
  const sid = str(data.conversationId);
  if (!SESSION_ID_RE.test(sid)) return [];
  const ops: Op[] = [
    { kind: "set", key: "@pane_agent", value: "agy" },
    { kind: "set", key: "@pane_session_id", value: sid },
  ];
  const cwd = str(data.cwd);
  if (cwd) ops.push({ kind: "set", key: "@pane_cwd", value: cwd });
  return ops;
}

function subagentsOp(before: string, after: string): Op[] {
  if (after === before) return [];
  return [
    after
      ? { kind: "set", key: "@pane_subagents", value: after }
      : { kind: "unset", key: "@pane_subagents" },
  ];
}

// A subagent's events touch only the parent's list of live subagents: its
// tools and turns are its own, and its conversation id is not the pane's.
function subagentEventOps(
  event: string,
  data: HookData,
  state: PaneState,
): Op[] {
  const id = str(data.conversationId);
  if (!SESSION_ID_RE.test(id)) return [];
  switch (event) {
    case "SessionStart":
      return subagentsOp(
        state.subagents,
        appendSubagent(state.subagents, "subagent", id),
      );
    // A subagent that stops with work of its own still running is not done.
    case "Stop":
      if (data.fullyIdle === false) return [];
      return subagentsOp(state.subagents, removeSubagent(state.subagents, id));
    default:
      return [];
  }
}

const RUNNING: Op = { kind: "set", key: "@pane_status", value: "running" };

function stopOps(
  data: HookData,
  state: PaneState,
  facts: TranscriptFacts,
): Op[] {
  const reason = str(data.terminationReason);
  if (ERROR_REASONS.has(reason)) {
    return [
      { kind: "set", key: "@pane_status", value: "error" },
      {
        kind: "set",
        key: "@pane_wait_reason",
        value: formatToolError(str(data.error) || reason),
      },
      { kind: "unset", key: "@pane_background" },
    ];
  }
  // agy resumes on its own when the work still running reports back, and
  // ends with a Stop whose fullyIdle is true.
  if (data.fullyIdle === false) {
    if (asksUser(str(data.finalModelOutput) || facts.lastResponse)) {
      return [
        { kind: "set", key: "@pane_status", value: "waiting" },
        { kind: "set", key: "@pane_wait_reason", value: "question" },
        { kind: "unset", key: "@pane_background" },
      ];
    }
    return [
      RUNNING,
      { kind: "unset", key: "@pane_wait_reason" },
      {
        kind: "set",
        key: "@pane_background",
        value: backgroundLabel(facts.openShells, count(state.subagents)),
      },
    ];
  }
  return [
    { kind: "set", key: "@pane_status", value: "idle" },
    ...unsetOps(["@pane_wait_reason", "@pane_background", "@pane_subagents"]),
  ];
}

export function eventToOps(
  event: string,
  data: HookData,
  state: PaneState,
  facts: TranscriptFacts = NO_FACTS,
): Op[] {
  if (isSubagentEvent(data)) return subagentEventOps(event, data, state);
  const now = nowSec();
  const toolCall = record(data.toolCall);
  const tool = truncate(str(toolCall.name), TOOL_SUBJECT_MAX_CHARS);
  const activity: Op = {
    kind: "set",
    key: "@pane_last_activity_at",
    value: now,
  };
  const body: Op[] = (() => {
    switch (event) {
      case "SessionStart":
        return sessionStartBody({
          staleKeys: STALE_AT_SESSION_START,
          nowSec: now,
        });

      case "PreInvocation": {
        // invocationNum restarts at 0 with each prompt the user submits, and
        // also when a finished background task or a subagent's message
        // resumes the turn; that keeps the user's prompt and its start.
        if (data.invocationNum !== 0 || facts.userPrompt === false) {
          return [
            RUNNING,
            ...unsetOps(["@pane_wait_reason", "@pane_background"]),
            activity,
          ];
        }
        const prompt = maskPrompt(data.lastUserInput);
        return [
          ...promptStartTrio({ nowSec: now }),
          prompt
            ? { kind: "set", key: "@pane_prompt", value: prompt }
            : { kind: "unset", key: "@pane_prompt" },
          ...unsetOps([
            "@pane_wait_reason",
            "@pane_current_tool",
            "@pane_current_tool_subject",
            "@pane_last_tool_error",
            "@pane_background",
          ]),
        ];
      }

      case "PreToolUse": {
        if (!tool) return [];
        const wait = WAIT_TOOLS[tool];
        return [
          wait
            ? { kind: "set", key: "@pane_status", value: "waiting" }
            : RUNNING,
          wait
            ? { kind: "set", key: "@pane_wait_reason", value: wait }
            : { kind: "unset", key: "@pane_wait_reason" },
          ...toolStartOps({
            tool,
            subject: extractToolSubject(str(toolCall.name), toolCall.args),
          }),
          activity,
        ];
      }

      case "PostToolUse": {
        if (!tool) return [];
        const ops: Op[] = [];
        if (["waiting", "error", "idle"].includes(state.status)) {
          ops.push(RUNNING, { kind: "unset", key: "@pane_wait_reason" });
        }
        if (tool === state.currentTool) {
          ops.push(
            ...unsetOps(["@pane_current_tool", "@pane_current_tool_subject"]),
          );
        }
        ops.push({ kind: "set", key: "@pane_last_tool", value: tool });
        const args = record(toolCall.args);
        const edited = EDIT_TOOLS.has(tool)
          ? stripControls(str(args.Path))
          : "";
        const subject = edited
          ? ""
          : extractToolSubject(str(toolCall.name), args);
        ops.push(
          edited
            ? { kind: "set", key: "@pane_last_edit_file", value: edited }
            : { kind: "unset", key: "@pane_last_edit_file" },
          subject
            ? { kind: "set", key: "@pane_last_tool_subject", value: subject }
            : { kind: "unset", key: "@pane_last_tool_subject" },
        );
        const error = str(data.error);
        ops.push(
          error
            ? {
              kind: "set",
              key: "@pane_last_tool_error",
              value: formatToolError(error),
            }
            : { kind: "unset", key: "@pane_last_tool_error" },
        );
        const subagent = tool === "invoke_subagent"
          ? createdSubagentId(data.result)
          : "";
        if (subagent) {
          // Replaces an entry the subagent's own SessionStart made first,
          // which could not know the type.
          const type = str(args.TypeName) || "subagent";
          ops.push(...subagentsOp(
            state.subagents,
            appendSubagent(
              removeSubagent(state.subagents, subagent),
              type,
              subagent,
            ),
          ));
        }
        ops.push({ kind: "unset", key: "@pane_background" }, activity);
        return ops;
      }

      case "Stop":
        return [
          ...stopOps(data, state, facts),
          ...unsetOps(["@pane_current_tool", "@pane_current_tool_subject"]),
          activity,
        ];

      default:
        return [];
    }
  })();
  const heal = selfHealOps(data);
  if (body.length === 0 || heal.length === 0) return [];
  return [...heal, ...body];
}

// --- I/O ---

export function paneStateFrom(showOptionsOutput: string): PaneState {
  const options = parseShowOptions(showOptionsOutput);
  const get = (key: string) => (options.get(key) ?? "").trim();
  return {
    status: get("@pane_status"),
    currentTool: get("@pane_current_tool"),
    subagents: get("@pane_subagents"),
  };
}

type EarlyExit =
  | "no-event"
  | "invalid-pane-id"
  | "embedded"
  | "json-parse-error"
  | "subagent-event"
  | "no-ops"
  | null;

// Opaque ids and decisions only: the prompt and tool arguments stay out.
interface LogRecord {
  ts: string;
  pid: number;
  event: string;
  conversation_id: string | null;
  subagent: boolean;
  tmux_pane: string | null;
  early_exit: EarlyExit;
  pre_state: PaneState | null;
  user_prompt: boolean | null;
  open_shells: number | null;
  ops: Array<{ kind: "set" | "unset"; key: string }>;
  apply_code: number | null;
  lock: LockResult | null;
  lock_wait_ms: number | null;
}

function logPath(): string | null {
  const home = process.env.HOME;
  return home
    ? join(home, ".gemini/antigravity-cli/logs/agy-pane-status.log")
    : null;
}

async function main(): Promise<void> {
  const log: LogRecord = {
    ts: new Date().toISOString(),
    pid: process.pid,
    event: process.argv[2] ?? "",
    conversation_id: null,
    subagent: false,
    tmux_pane: null,
    early_exit: null,
    pre_state: null,
    user_prompt: null,
    open_shells: null,
    ops: [],
    apply_code: null,
    lock: null,
    lock_wait_ms: null,
  };
  const pane = process.env.TMUX_PANE ?? "";
  let locked = false;
  try {
    // Without a pane there is nothing to write, and no log line either:
    // every agy run outside tmux would add one.
    if (!pane) return;
    log.tmux_pane = pane;
    if (!log.event) {
      log.early_exit = "no-event";
      return;
    }
    if (!PANE_ID_RE.test(pane)) {
      log.early_exit = "invalid-pane-id";
      return;
    }
    if (await isEmbedded(process.pid, processTableParents())) {
      log.early_exit = "embedded";
      return;
    }

    let data: HookData = {};
    try {
      data = record(JSON.parse(await text(process.stdin)));
    } catch {
      log.early_exit = "json-parse-error";
      return;
    }
    log.conversation_id = str(data.conversationId) || null;
    log.subagent = isSubagentEvent(data);
    if (
      log.subagent && log.event !== "SessionStart" && log.event !== "Stop"
    ) {
      log.early_exit = "subagent-event";
      return;
    }

    // The transcript does not depend on the pane, so it is read before the
    // lock is taken and keeps the other hooks from waiting on it.
    const facts = await transcriptFacts(log.event, data);
    log.user_prompt = facts.userPrompt;
    log.open_shells = facts.openShells;
    const { output, lock, waitedMs } = await lockAndShowOptions({
      key: LOCK_KEY,
      pane,
      label: LOG_LABEL,
    });
    locked = lock === "held";
    log.lock = lock;
    log.lock_wait_ms = waitedMs;
    const state = paneStateFrom(output);
    log.pre_state = state;
    const ops = eventToOps(log.event, data, state, facts);
    log.ops = ops.map((op) => ({ kind: op.kind, key: op.key }));
    if (ops.length === 0) {
      log.early_exit = "no-ops";
    } else {
      // The lock is released in the same call; a failed call stops before
      // the release, and the finally block releases it.
      const args = chainSetArgs(pane, ops);
      if (locked) {
        args.push(";", ...unlockArgs(LOCK_KEY, pane, String(process.pid)));
      }
      const applied = await run("tmux", args);
      log.apply_code = applied.code;
      if (applied.code !== 0) {
        console.error(
          `${LOG_LABEL}: tmux set failed: ${applied.stderr.trim()}`,
        );
      } else if (locked) locked = false;
    }
    if (log.event === "Stop" && !log.subagent) startUsageRefresh();
  } finally {
    if (locked) {
      await run("tmux", unlockArgs(LOCK_KEY, pane, String(process.pid)));
    }
    const path = logPath();
    if (path && log.tmux_pane) await appendJsonlLog(path, log);
  }
}

// Detached and unawaited: the fetch outlives the hook, and agy would wait on
// an inherited stdout until it closed.
function startUsageRefresh(): void {
  try {
    const child = spawn(join(import.meta.dirname, "agy-usage.ts"), [], {
      detached: true,
      stdio: "ignore",
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    // The row update above is what this hook is for.
  }
}

if (import.meta.main) {
  await main();
}
