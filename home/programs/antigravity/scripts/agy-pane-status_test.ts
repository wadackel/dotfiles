import { test } from "bun:test";
import { assertEquals, assertStringIncludes } from "@std/assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../agents/lib/proc.ts";
import {
  eventToOps,
  extractToolSubject,
  isSubagentEvent,
} from "./agy-pane-status.ts";
import type { Op } from "../../tmux/shared/pane-shared.ts";

const SCRIPT = join(import.meta.dirname, "agy-pane-status.ts");
const ID = "338d0bb3-2f7a-4352-84c7-fa5d76c10452";
const BASE = { conversationId: ID, cwd: "/repo" };
const IDLE = { currentTool: "" };

function asMap(ops: Op[]): Map<string, string | null> {
  return new Map(
    ops.map((op) => [op.key, op.kind === "set" ? op.value : null]),
  );
}

test("every event names the pane agy with its conversation and directory", () => {
  const ops = asMap(
    eventToOps("Stop", { ...BASE, terminationReason: "NO_TOOL_CALL" }, IDLE),
  );
  assertEquals(ops.get("@pane_agent"), "agy");
  assertEquals(ops.get("@pane_session_id"), ID);
  assertEquals(ops.get("@pane_cwd"), "/repo");
});

test("SessionStart clears what another agent left on the pane", () => {
  const ops = asMap(eventToOps("SessionStart", BASE, IDLE));
  assertEquals(ops.get("@pane_status"), "idle");
  assertEquals(ops.get("@pane_subagents"), null);
  assertEquals(ops.get("@pane_background"), null);
  assertEquals(ops.get("@pane_prompt"), null);
  assertEquals(ops.get("@pane_agent"), "agy");
});

test("the first PreInvocation of a turn starts running with the prompt", () => {
  const ops = asMap(eventToOps("PreInvocation", {
    ...BASE,
    invocationNum: 0,
    lastUserInput: "Fix\nthe   failing test",
  }, IDLE));
  assertEquals(ops.get("@pane_status"), "running");
  assertEquals(ops.get("@pane_prompt"), "Fix the failing test");
  assertEquals(ops.get("@pane_current_tool"), null);
});

test("a later PreInvocation keeps the prompt", () => {
  const ops = asMap(eventToOps("PreInvocation", {
    ...BASE,
    invocationNum: 2,
    lastUserInput: "Fix the failing test",
  }, IDLE));
  assertEquals(ops.get("@pane_status"), "running");
  assertEquals(ops.has("@pane_prompt"), false);
});

test("PreToolUse records the tool and its subject", () => {
  const ops = asMap(eventToOps("PreToolUse", {
    ...BASE,
    toolCall: { name: "run_command", args: { CommandLine: "npm test\necho" } },
  }, IDLE));
  assertEquals(ops.get("@pane_current_tool"), "run_command");
  assertEquals(ops.get("@pane_current_tool_subject"), "npm test");
});

test("PostToolUse clears the current tool only when it is the one that ran", () => {
  const call = { name: "read_file", args: { Path: "/repo/src/a.ts" } };
  const same = asMap(
    eventToOps("PostToolUse", { ...BASE, toolCall: call, error: "" }, {
      currentTool: "read_file",
    }),
  );
  assertEquals(same.get("@pane_current_tool"), null);
  assertEquals(same.get("@pane_last_tool"), "read_file");
  assertEquals(same.get("@pane_last_tool_subject"), "a.ts");
  assertEquals(same.get("@pane_last_tool_error"), null);
  const other = asMap(eventToOps("PostToolUse", { ...BASE, toolCall: call }, {
    currentTool: "run_command",
  }));
  assertEquals(other.has("@pane_current_tool"), false);
});

test("PostToolUse keeps the tool's error", () => {
  const ops = asMap(eventToOps("PostToolUse", {
    ...BASE,
    toolCall: { name: "run_command", args: {} },
    error: "exit status 1",
  }, IDLE));
  assertEquals(ops.get("@pane_last_tool_error"), "exit status 1");
});

test("Stop ends idle, or error with the reason", () => {
  for (const reason of ["NO_TOOL_CALL", "USER_CANCELED"]) {
    const ops = asMap(
      eventToOps("Stop", { ...BASE, terminationReason: reason }, IDLE),
    );
    assertEquals(ops.get("@pane_status"), "idle");
    assertEquals(ops.get("@pane_current_tool"), null);
  }
  const failed = asMap(eventToOps("Stop", {
    ...BASE,
    terminationReason: "ERROR",
    error: "quota exhausted",
  }, IDLE));
  assertEquals(failed.get("@pane_status"), "error");
  assertEquals(failed.get("@pane_wait_reason"), "quota exhausted");
});

test("events with nothing to show write nothing", () => {
  assertEquals(eventToOps("PostInvocation", BASE, IDLE), []);
  assertEquals(eventToOps("PreToolUse", { ...BASE, toolCall: {} }, IDLE), []);
});

test("a conversation id outside the allowlist is not written", () => {
  const ops = asMap(
    eventToOps("SessionStart", { conversationId: "../x" }, IDLE),
  );
  assertEquals(ops.has("@pane_session_id"), false);
});

test("isSubagentEvent: only a different root conversation is a subagent", () => {
  assertEquals(isSubagentEvent(BASE), false);
  assertEquals(isSubagentEvent({ ...BASE, rootConversationId: ID }), false);
  assertEquals(isSubagentEvent({ ...BASE, rootConversationId: "other" }), true);
});

test("extractToolSubject: command, path, then query", () => {
  assertEquals(extractToolSubject({ TargetFile: "/a/b/c.md" }), "c.md");
  assertEquals(extractToolSubject({ Query: "needle" }), "needle");
  assertEquals(extractToolSubject(null), "");
});

// Runs the script as agy does, against a tmux server of its own.
async function withPane(
  body: (
    fire: (event: string, data: object) => Promise<string>,
    show: () => Promise<string>,
  ) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "agy-pane-status-"));
  const socket = join(dir, "tmux.sock");
  try {
    await run("tmux", ["-S", socket, "new-session", "-d", "sleep 600"]);
    const pane =
      (await run("tmux", ["-S", socket, "display-message", "-p", "#{pane_id}"]))
        .stdout.trim();
    const env = { TMUX: `${socket},0,0`, TMUX_PANE: pane };
    const fire = async (event: string, data: object) => {
      const r = await run(SCRIPT, [event], {
        env,
        stdin: JSON.stringify(data),
      });
      assertEquals(r.code, 0, r.stderr);
      return r.stdout;
    };
    const show = async () =>
      (await run("tmux", ["-S", socket, "show-options", "-p", "-t", pane]))
        .stdout;
    await body(fire, show);
  } finally {
    await run("tmux", ["-S", socket, "kill-server"]);
    await rm(dir, { recursive: true, force: true });
  }
}

test("the script prints nothing, so agy keeps its own permission checks", async () => {
  await withPane(async (fire, show) => {
    const out = await fire("PreToolUse", {
      ...BASE,
      toolCall: { name: "run_command", args: { CommandLine: "make;" } },
    });
    assertEquals(out, "");
    assertStringIncludes(await show(), '@pane_current_tool_subject "make;"');
  });
});

test("the script leaves the pane alone for a subagent's events", async () => {
  await withPane(async (fire, show) => {
    await fire("PreInvocation", {
      ...BASE,
      invocationNum: 0,
      lastUserInput: "parent",
    });
    await fire("Stop", {
      conversationId: "sub",
      rootConversationId: ID,
      terminationReason: "NO_TOOL_CALL",
    });
    const options = await show();
    assertStringIncludes(options, "@pane_status running");
    assertStringIncludes(options, `@pane_session_id ${ID}`);
  });
});
