#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null

// Bridges Antigravity CLI (agy) hook events → tmux pane options read by
// Agentower (pane_row.ts:TMUX_FORMAT). ../default.nix registers it in
// ~/.gemini/config/hooks.json, invoked as: agy-pane-status.ts <EventName>.
//
// Prints nothing on stdout: on agy 1.5.21 a PreToolUse hook that prints `{}`
// denies the tool call, while empty output leaves the normal permission checks.

import { spawn } from "node:child_process";
import { text } from "node:stream/consumers";
import { basename, join } from "node:path";
import { run } from "../../agents/lib/proc.ts";
import {
  isEmbedded,
  parsePsLine,
  type PsRow,
} from "../../tmux/shared/agent-presence.ts";
import {
  ALL_PANE_OPTIONS_FOR_AGY,
  ALL_PANE_OPTIONS_FOR_CLAUDE,
  ALL_PANE_OPTIONS_FOR_CODEX,
  chainSetArgs,
  formatToolError,
  maskPrompt,
  type Op,
  promptStartTrio,
  SESSION_ID_RE,
  sessionStartBody,
  TOOL_SUBJECT_MAX_CHARS,
  toolStartOps,
  truncate,
  unsetOps,
} from "../../tmux/shared/pane-shared.ts";

export type HookData = Record<string, unknown>;

export interface PaneState {
  currentTool: string;
}

const PANE_ID_RE = /^%\d+$/;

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

const ERROR_REASONS = new Set(["ERROR", "MAX_TOKEN_BUDGET_EXCEEDED"]);

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function nowSec(): string {
  return String(Math.floor(Date.now() / 1000));
}

// Subagents fire the same hooks under the parent's pane; from agy 1.5.22 on
// they carry the root conversation's id, which tells them apart.
export function isSubagentEvent(data: HookData): boolean {
  const root = str(data.rootConversationId);
  return root !== "" && root !== str(data.conversationId);
}

const PATH_ARGS = [
  "Path",
  "AbsolutePath",
  "TargetFile",
  "File",
  "DirectoryPath",
];

export function extractToolSubject(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const a = args as Record<string, unknown>;
  const command = str(a.CommandLine).split("\n")[0].trim();
  if (command) return truncate(command, TOOL_SUBJECT_MAX_CHARS);
  for (const key of PATH_ARGS) {
    const path = str(a[key]);
    if (path) return truncate(basename(path), TOOL_SUBJECT_MAX_CHARS);
  }
  const other = str(a.Query) || str(a.Url);
  return other ? truncate(other, TOOL_SUBJECT_MAX_CHARS) : "";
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

export function eventToOps(
  event: string,
  data: HookData,
  state: PaneState,
): Op[] {
  const now = nowSec();
  const toolCall = (data.toolCall ?? {}) as HookData;
  const tool = truncate(str(toolCall.name), TOOL_SUBJECT_MAX_CHARS);
  const body: Op[] = (() => {
    switch (event) {
      case "SessionStart":
        return sessionStartBody({
          staleKeys: STALE_AT_SESSION_START,
          nowSec: now,
        });

      case "PreInvocation": {
        // invocationNum restarts at 0 with each prompt the user submits; the
        // later invocations of the same turn only keep the row fresh.
        if (data.invocationNum !== 0) {
          return [
            { kind: "set", key: "@pane_status", value: "running" },
            { kind: "set", key: "@pane_last_activity_at", value: now },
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
          ]),
        ];
      }

      case "PreToolUse": {
        if (!tool) return [];
        return [
          { kind: "set", key: "@pane_status", value: "running" },
          ...toolStartOps({ tool, subject: extractToolSubject(toolCall.args) }),
          { kind: "set", key: "@pane_last_activity_at", value: now },
        ];
      }

      case "PostToolUse": {
        if (!tool) return [];
        const ops: Op[] = [];
        if (tool === state.currentTool) {
          ops.push(
            ...unsetOps(["@pane_current_tool", "@pane_current_tool_subject"]),
          );
        }
        ops.push({ kind: "set", key: "@pane_last_tool", value: tool });
        const subject = extractToolSubject(toolCall.args);
        ops.push(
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
        ops.push({ kind: "set", key: "@pane_last_activity_at", value: now });
        return ops;
      }

      case "Stop": {
        const reason = str(data.terminationReason);
        const ops: Op[] = ERROR_REASONS.has(reason)
          ? [
            { kind: "set", key: "@pane_status", value: "error" },
            {
              kind: "set",
              key: "@pane_wait_reason",
              value: formatToolError(str(data.error) || reason),
            },
          ]
          : [
            { kind: "set", key: "@pane_status", value: "idle" },
            { kind: "unset", key: "@pane_wait_reason" },
          ];
        return [
          ...ops,
          ...unsetOps(["@pane_current_tool", "@pane_current_tool_subject"]),
          { kind: "set", key: "@pane_last_activity_at", value: now },
        ];
      }

      default:
        return [];
    }
  })();
  const heal = selfHealOps(data);
  if (body.length === 0 || heal.length === 0) return [];
  return [...heal, ...body];
}

async function fetchParent(pid: number): Promise<PsRow | null> {
  const { code, stdout } = await run("ps", [
    "-p",
    String(pid),
    "-o",
    "ppid=,comm=",
  ]);
  return code === 0 ? parsePsLine(stdout) : null;
}

async function main(): Promise<void> {
  const event = process.argv[2] ?? "";
  const pane = process.env.TMUX_PANE ?? "";
  if (!event || !PANE_ID_RE.test(pane)) return;
  if (await isEmbedded(process.pid, fetchParent)) return;

  let data: HookData = {};
  const raw = await text(process.stdin);
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      data = parsed as HookData;
    }
  } catch {
    return;
  }
  if (isSubagentEvent(data)) return;

  const current = await run("tmux", [
    "display-message",
    "-p",
    "-t",
    pane,
    "#{@pane_current_tool}",
  ]);
  const ops = eventToOps(event, data, {
    currentTool: current.code === 0 ? current.stdout.trim() : "",
  });
  if (ops.length) await run("tmux", chainSetArgs(pane, ops));
  if (event === "Stop") startUsageRefresh();
}

// Detached and unawaited: the fetch outlives the hook's five-second limit, and
// agy would wait on an inherited stdout until it closed.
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
