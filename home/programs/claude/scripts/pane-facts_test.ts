import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  eventToOps,
  type HookData,
  NO_PROBE,
  paneStateFrom,
} from "./claude-pane-status.ts";

// Plays hook events through the pane options as the live script does, and
// returns what the pane shows after each.
function play(
  events: Array<[string, HookData?]>,
  options = new Map<string, string>(),
): string[] {
  return events.map(([event, data]) => {
    const pane = [...options].map(([k, v]) => `${k} ${JSON.stringify(v)}`);
    const ops = eventToOps(
      event,
      { session_id: "s1", ...data },
      paneStateFrom(pane.join("\n")),
      NO_PROBE,
    );
    for (const op of ops) {
      if (op.kind === "set") options.set(op.key, op.value);
      else options.delete(op.key);
    }
    return [options.get("@pane_status"), options.get("@pane_wait_reason")]
      .filter(Boolean).join("/");
  });
}

const last = (shown: string[]) => shown[shown.length - 1];
const agentTask = { id: "a1", type: "subagent", status: "running" };
const START: Array<[string, HookData?]> = [
  ["SessionStart", { source: "startup" }],
  ["UserPromptSubmit", { prompt: "go" }],
];
const SELF_RESUME: [string, HookData] = ["UserPromptSubmit", {
  prompt: "<task-notification>\n<task-id>b1</task-id>",
}];

test("Escape during a turn → idle", () => {
  assert.equal(
    last(play([
      ...START,
      ["PreToolUse", { tool_name: "Bash" }],
      ["Interrupt", { reason: "stop" }],
    ])),
    "idle",
  );
});

test("a refused permission dialog → idle", () => {
  assert.deepEqual(
    play([
      ...START,
      ["PreToolUse", { tool_name: "Bash" }],
      ["PermissionRequest", { tool_name: "Bash" }],
      ["Interrupt", { reason: "permission_denied" }],
    ]).slice(-2),
    ["waiting/permission", "idle"],
  );
});

test("Escape at a question dialog → idle", () => {
  assert.deepEqual(
    play([
      ...START,
      ["PreToolUse", { tool_name: "AskUserQuestion" }],
      ["Interrupt", { reason: "stop" }],
    ]).slice(-2),
    ["waiting/question", "idle"],
  );
});

test("a turn that ends in a question → waiting at once, kept over idle_prompt", () => {
  assert.deepEqual(
    play([
      ...START,
      ["Stop", { last_assistant_message: "Commit this?" }],
      ["Notification", { notification_type: "idle_prompt" }],
      ["UserPromptSubmit", { prompt: "yes" }],
    ]).slice(-3),
    ["waiting/question", "waiting/question", "running"],
  );
});

test("a question outlives a turn Claude Code started itself", () => {
  assert.deepEqual(
    play([
      ...START,
      ["Stop", {
        last_assistant_message: "Merge it?",
        background_tasks: [agentTask],
      }],
      SELF_RESUME,
      ["Stop", { last_assistant_message: "The build passed." }],
    ]).slice(-3),
    ["waiting/question", "running", "waiting/question"],
  );
});

test("a denial by the auto mode classifier → still running", () => {
  assert.equal(
    last(play([
      ...START,
      ["PreToolUse", { tool_name: "Bash" }],
      ["PermissionDenied", { tool_name: "Bash" }],
    ])),
    "running",
  );
});

test("a subagent's permission dialog shows over an open question", () => {
  assert.deepEqual(
    play([
      ...START,
      ["SubagentStart", { agent_id: "a1", agent_type: "general-purpose" }],
      ["Stop", {
        last_assistant_message: "Keep both?",
        background_tasks: [agentTask],
      }],
      ["PermissionRequest", { agent_id: "a1", tool_name: "Bash" }],
      ["PostToolUse", { agent_id: "a1", tool_name: "Bash" }],
    ]).slice(-3),
    ["waiting/question", "waiting/permission", "waiting/question"],
  );
});

test("Escape while a background agent works → still running", () => {
  assert.equal(
    last(play([
      ...START,
      ["SubagentStart", { agent_id: "a1", agent_type: "general-purpose" }],
      ["Interrupt", { reason: "stop" }],
    ])),
    "running",
  );
});

test("a pane from before the facts were recorded keeps its question", () => {
  const pane = new Map([
    ["@pane_agent", "claude"],
    ["@pane_status", "waiting"],
    ["@pane_wait_reason", "question"],
    ["@pane_background", "agent 1"],
  ]);
  assert.deepEqual(
    play([SELF_RESUME, ["Stop", { last_assistant_message: "Done." }]], pane),
    ["running", "waiting/question"],
  );
});
