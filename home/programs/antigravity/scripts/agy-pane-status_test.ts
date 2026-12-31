import "../../tmux/shared/without-asks-model.ts";
import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../agents/lib/proc.ts";
import {
  backgroundLabel,
  eventToOps,
  extractToolSubject,
  isSubagentEvent,
  NO_FACTS,
  openShellCount,
  type PaneState,
  parseTranscript,
  startedByUser,
  type TranscriptFacts,
} from "./agy-pane-status.ts";
import type { Op } from "../../tmux/shared/pane-shared.ts";
import { parseShowOptions } from "../../tmux/shared/pane-writer-io.ts";
import { readAgentUsage } from "../../tmux/shared/agent-usage.ts";

const SCRIPT = join(import.meta.dirname, "agy-pane-status.ts");
const ID = "338d0bb3-2f7a-4352-84c7-fa5d76c10452";
const SUB = "d0551242-582f-4cd6-9f60-7ba31ce8c1b5";
const BASE = { conversationId: ID, rootConversationId: ID, cwd: "/repo" };
const SUB_BASE = { conversationId: SUB, rootConversationId: ID, cwd: "/repo" };
const IDLE: PaneState = { status: "idle", currentTool: "", subagents: "" };
const RUNNING: PaneState = { ...IDLE, status: "running" };

function asMap(ops: Op[]): Map<string, string | null> {
  return new Map(
    ops.map((op) => [op.key, op.kind === "set" ? op.value : null]),
  );
}

function facts(over: Partial<TranscriptFacts>): TranscriptFacts {
  return { ...NO_FACTS, ...over };
}

// --- Transcript fixtures, shaped like agy 1.5.29's transcript_full.jsonl ---

const step = (index: number, type: string, extra: object = {}) => ({
  step_index: index,
  source: "MODEL",
  type,
  status: "DONE",
  created_at: "2026-12-20T01:42:39Z",
  ...extra,
});
const planner = (index: number, calls: object[] = [], content = "") =>
  step(index, "PLANNER_RESPONSE", {
    content,
    ...(calls.length ? { tool_calls: calls } : {}),
  });
const running = (index: number, task: number, description: string) =>
  step(index, "GENERIC", {
    status: "RUNNING",
    content:
      `Created At: 2026-12-20T10:42:43+09:00\nTool is running as a background task with task id: ${ID}/task-${task}\nTask Description: ${description}\nTask logs are available at: file:///x/task-${task}.log`,
  });
const message = (index: number, body: string) =>
  step(index, "SYSTEM_MESSAGE", {
    source: "SYSTEM",
    content:
      `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-20T01:42:54Z sender=${ID}/task-3 priority=MESSAGE_PRIORITY_HIGH content=${body}\n</SYSTEM_MESSAGE>`,
  });
const user = (index: number, text: string) =>
  step(index, "USER_INPUT", {
    source: "USER_EXPLICIT",
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
  });
// A string is written as it is, as a line cut by a concurrent write.
const jsonl = (steps: (object | string)[]) =>
  steps.map((s) => typeof s === "string" ? s : JSON.stringify(s)).join("\n") +
  "\n";
const runCommand = (args: object = {}) => ({
  name: "run_command",
  args: { CommandLine: "sleep 8", WaitMsBeforeAsync: 500, ...args },
});

// A turn that left `sleep 8` running and ended (Stop with fullyIdle false).
const LEFT_RUNNING = [
  user(0, "Run sleep 8 in the background"),
  step(1, "SYSTEM_MESSAGE", { source: "SYSTEM_SDK", content: "vocab" }),
  planner(2, [runCommand(), { name: "invoke_subagent", args: {} }]),
  running(3, 3, "sleep 8"),
  step(4, "GENERIC", { content: `Created the following subagent: {}` }),
  planner(5, [], "Waiting for `sleep 8` to finish."),
];

// --- Pure decisions ---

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
  assertEquals(ops.get("@pane_last_edit_file"), null);
  assertEquals(ops.get("@pane_prompt"), null);
  assertEquals(ops.get("@pane_agent"), "agy");
});

test("the user's prompt starts a turn with the prompt and a new start time", () => {
  for (const userPrompt of [true, null]) {
    const ops = asMap(eventToOps(
      "PreInvocation",
      {
        ...BASE,
        invocationNum: 0,
        lastUserInput: "Fix\nthe   failing test",
      },
      IDLE,
      facts({ userPrompt }),
    ));
    assertEquals(ops.get("@pane_status"), "running");
    assertEquals(ops.get("@pane_prompt"), "Fix the failing test");
    assertEquals(typeof ops.get("@pane_started_at"), "string");
    assertEquals(ops.get("@pane_current_tool"), null);
    assertEquals(ops.get("@pane_background"), null);
  }
});

test("a turn resumed by background work keeps the prompt and its start", () => {
  const ops = asMap(eventToOps(
    "PreInvocation",
    {
      ...BASE,
      invocationNum: 0,
      lastUserInput: "Run sleep 8 in the background",
    },
    RUNNING,
    facts({ userPrompt: false }),
  ));
  assertEquals(ops.get("@pane_status"), "running");
  assertEquals(ops.get("@pane_background"), null);
  assertEquals(ops.get("@pane_wait_reason"), null);
  assertEquals(ops.has("@pane_prompt"), false);
  assertEquals(ops.has("@pane_started_at"), false);
});

test("a later PreInvocation keeps the prompt", () => {
  const ops = asMap(eventToOps("PreInvocation", {
    ...BASE,
    invocationNum: 2,
    lastUserInput: "Fix the failing test",
  }, RUNNING));
  assertEquals(ops.get("@pane_status"), "running");
  assertEquals(ops.has("@pane_prompt"), false);
});

test("PreToolUse records the tool and its subject", () => {
  const ops = asMap(eventToOps("PreToolUse", {
    ...BASE,
    toolCall: { name: "run_command", args: { CommandLine: "npm test\necho" } },
  }, RUNNING));
  assertEquals(ops.get("@pane_status"), "running");
  assertEquals(ops.get("@pane_wait_reason"), null);
  assertEquals(ops.get("@pane_current_tool"), "run_command");
  assertEquals(ops.get("@pane_current_tool_subject"), "npm test");
});

test("ask_question and exit_plan_mode wait for the user", () => {
  const cases = [["ask_question", "question"], [
    "exit_plan_mode",
    "plan review",
  ]];
  for (const [name, reason] of cases) {
    const ops = asMap(eventToOps("PreToolUse", {
      ...BASE,
      toolCall: { name, args: {} },
    }, RUNNING));
    assertEquals(ops.get("@pane_status"), "waiting");
    assertEquals(ops.get("@pane_wait_reason"), reason);
  }
});

test("PostToolUse brings a waiting, failed or idle pane back to running", () => {
  for (const status of ["waiting", "error", "idle"]) {
    const ops = asMap(eventToOps("PostToolUse", {
      ...BASE,
      toolCall: { name: "ask_question", args: {} },
    }, { ...IDLE, status, currentTool: "ask_question" }));
    assertEquals(ops.get("@pane_status"), "running");
    assertEquals(ops.get("@pane_wait_reason"), null);
    assertEquals(ops.get("@pane_background"), null);
  }
  const ops = asMap(eventToOps("PostToolUse", {
    ...BASE,
    toolCall: { name: "read_file", args: {} },
  }, RUNNING));
  assertEquals(ops.has("@pane_status"), false);
});

test("PostToolUse clears the current tool only when it is the one that ran", () => {
  const call = { name: "read_file", args: { Path: "/repo/src/a.ts" } };
  const same = asMap(
    eventToOps("PostToolUse", { ...BASE, toolCall: call, error: "" }, {
      ...RUNNING,
      currentTool: "read_file",
    }),
  );
  assertEquals(same.get("@pane_current_tool"), null);
  assertEquals(same.get("@pane_last_tool"), "read_file");
  assertEquals(same.get("@pane_last_tool_subject"), "a.ts");
  assertEquals(same.get("@pane_last_tool_error"), null);
  assertEquals(same.get("@pane_last_edit_file"), null);
  const other = asMap(eventToOps("PostToolUse", { ...BASE, toolCall: call }, {
    ...RUNNING,
    currentTool: "run_command",
  }));
  assertEquals(other.has("@pane_current_tool"), false);
});

test("a finished write_file or edit_file names the file and drops the subject", () => {
  for (const name of ["write_file", "edit_file"]) {
    const ops = asMap(eventToOps("PostToolUse", {
      ...BASE,
      toolCall: { name, args: { Path: "/repo/src/a\nb.ts", Target: "x" } },
    }, RUNNING));
    assertEquals(ops.get("@pane_last_edit_file"), "/repo/src/a b.ts");
    assertEquals(ops.get("@pane_last_tool_subject"), null);
  }
});

test("PostToolUse keeps the tool's error", () => {
  const ops = asMap(eventToOps("PostToolUse", {
    ...BASE,
    toolCall: { name: "run_command", args: {} },
    error: "exit status 1",
  }, RUNNING));
  assertEquals(ops.get("@pane_last_tool_error"), "exit status 1");
});

test("invoke_subagent's result adds the subagent under its type", () => {
  const result =
    `Created the following subagent:\n{\n  "conversationId":  "${SUB}",\n  "logAbsoluteUri":  "file:///x"\n}`;
  const call = {
    name: "invoke_subagent",
    args: { TypeName: "research", Role: "Quick Check", Prompt: "hi" },
  };
  const fresh = asMap(
    eventToOps("PostToolUse", { ...BASE, toolCall: call, result }, RUNNING),
  );
  assertEquals(fresh.get("@pane_subagents"), `research:${SUB}`);
  assertEquals(fresh.get("@pane_last_tool_subject"), "research/Quick Check");
  const seen = asMap(eventToOps("PostToolUse", {
    ...BASE,
    toolCall: call,
    result,
  }, { ...RUNNING, subagents: `general:a1|subagent:${SUB}` }));
  assertEquals(seen.get("@pane_subagents"), `general:a1|research:${SUB}`);
});

test("a subagent's SessionStart and Stop maintain the list and nothing else", () => {
  const start = eventToOps("SessionStart", SUB_BASE, RUNNING);
  assertEquals(start, [{
    kind: "set",
    key: "@pane_subagents",
    value: `subagent:${SUB}`,
  }]);
  const listed = { ...RUNNING, subagents: `research:${SUB}` };
  assertEquals(eventToOps("SessionStart", SUB_BASE, listed), []);
  assertEquals(
    eventToOps("Stop", { ...SUB_BASE, fullyIdle: false }, listed),
    [],
  );
  assertEquals(eventToOps("Stop", { ...SUB_BASE, fullyIdle: true }, listed), [
    { kind: "unset", key: "@pane_subagents" },
  ]);
  for (const event of ["PreInvocation", "PreToolUse", "PostToolUse"]) {
    assertEquals(
      eventToOps(event, {
        ...SUB_BASE,
        invocationNum: 0,
        toolCall: { name: "send_message", args: {} },
      }, listed),
      [],
    );
  }
});

test("Stop with work still running keeps the pane running with what runs", () => {
  const stop = { ...BASE, terminationReason: "NO_TOOL_CALL", fullyIdle: false };
  const cases: [PaneState, TranscriptFacts, string][] = [
    [RUNNING, facts({ openShells: 1 }), "shell 1"],
    [
      { ...RUNNING, subagents: `research:${SUB}` },
      facts({ openShells: 1 }),
      "shell 1 · agent 1",
    ],
    [{ ...RUNNING, subagents: "a:1|b:2" }, NO_FACTS, "agent 2"],
    [RUNNING, facts({ openShells: 0 }), "background"],
    [RUNNING, NO_FACTS, "background"],
  ];
  for (const [state, f, label] of cases) {
    const ops = asMap(eventToOps("Stop", stop, state, f));
    assertEquals(ops.get("@pane_status"), "running");
    assertEquals(ops.get("@pane_background"), label);
    assertEquals(ops.get("@pane_wait_reason"), null);
    assertEquals(ops.has("@pane_background_until"), false);
    assertEquals(ops.get("@pane_current_tool"), null);
  }
});

test("Stop that asks a question waits for the user even while work runs", () => {
  const stop = { ...BASE, terminationReason: "NO_TOOL_CALL", fullyIdle: false };
  for (
    const f of [
      facts({ openShells: 1, lastResponse: "Shall I deploy it?" }),
      facts({ openShells: 1, lastResponse: "続けますか？」" }),
    ]
  ) {
    const ops = asMap(eventToOps("Stop", stop, RUNNING, f));
    assertEquals(ops.get("@pane_status"), "waiting");
    assertEquals(ops.get("@pane_wait_reason"), "question");
    assertEquals(ops.get("@pane_background"), null);
  }
  const given = asMap(eventToOps(
    "Stop",
    {
      ...stop,
      finalModelOutput: "Which one?",
    },
    RUNNING,
    facts({ lastResponse: "Waiting." }),
  ));
  assertEquals(given.get("@pane_status"), "waiting");
});

test("Stop with nothing left ends idle and forgets the background work", () => {
  for (const fullyIdle of [true, undefined]) {
    const ops = asMap(eventToOps("Stop", {
      ...BASE,
      terminationReason: "NO_TOOL_CALL",
      fullyIdle,
    }, { ...RUNNING, subagents: `research:${SUB}` }));
    assertEquals(ops.get("@pane_status"), "idle");
    assertEquals(ops.get("@pane_background"), null);
    assertEquals(ops.get("@pane_subagents"), null);
    assertEquals(ops.get("@pane_wait_reason"), null);
  }
});

test("Stop on an error reason shows the error", () => {
  const failed = asMap(eventToOps("Stop", {
    ...BASE,
    terminationReason: "ERROR",
    error: "quota exhausted",
    fullyIdle: false,
  }, RUNNING));
  assertEquals(failed.get("@pane_status"), "error");
  assertEquals(failed.get("@pane_wait_reason"), "quota exhausted");
  assertEquals(failed.get("@pane_background"), null);
  for (const reason of ["MAX_INVOCATIONS", "MAX_FORCED_INVOCATIONS"]) {
    const ops = asMap(
      eventToOps("Stop", { ...BASE, terminationReason: reason }, RUNNING),
    );
    assertEquals(ops.get("@pane_status"), "error");
    assertEquals(ops.get("@pane_wait_reason"), reason);
  }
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
  assertEquals(isSubagentEvent({ conversationId: ID }), false);
  assertEquals(isSubagentEvent(BASE), false);
  assertEquals(isSubagentEvent(SUB_BASE), true);
});

test("extractToolSubject: command, path, subagent, URL host, MCP, query", () => {
  assertEquals(
    extractToolSubject("view_file", { TargetFile: "/a/b/c.md" }),
    "c.md",
  );
  assertEquals(
    extractToolSubject("invoke_subagent", {
      TypeName: "research",
      Role: "Docs",
    }),
    "research/Docs",
  );
  assertEquals(
    extractToolSubject("read_url_content", { Url: "https://example.com/a?b" }),
    "example.com",
  );
  assertEquals(extractToolSubject("mcp__github__get_issue", {}), "mcp: github");
  assertEquals(
    asMap(eventToOps("PreToolUse", {
      ...BASE,
      toolCall: { name: "mcp__claude-artifacts__publish_version", args: {} },
    }, RUNNING)).get("@pane_current_tool_subject"),
    "mcp: claude-artifacts",
  );
  assertEquals(
    extractToolSubject("grep_search", { Query: "needle" }),
    "needle",
  );
  assertEquals(extractToolSubject("run_command", null), "");
});

test("backgroundLabel: shells before agents, the generic label when neither", () => {
  assertEquals(backgroundLabel(2, 1), "shell 2 · agent 1");
  assertEquals(backgroundLabel(null, 0), "background");
});

// --- Transcript reading ---

test("startedByUser: the step before initialNumSteps tells a prompt from a resume", () => {
  // First prompt (the SessionStart hook's message comes after it), the
  // resume after `sleep 8` finished, then the next prompt.
  const steps = parseTranscript(jsonl([
    ...LEFT_RUNNING,
    user(6, "Say only: second"),
  ]));
  assertEquals(startedByUser(steps, 1), true);
  assertEquals(startedByUser(steps, 6), false);
  assertEquals(startedByUser(steps, 7), true);
  assertEquals(startedByUser(steps, 40), null);
  assertEquals(startedByUser(steps, undefined), null);
});

test("openShellCount counts commands that have not reported back", () => {
  assertEquals(openShellCount(parseTranscript(jsonl(LEFT_RUNNING))), 1);
  const reported = [
    ...LEFT_RUNNING,
    message(
      6,
      `Background command is still running after 30s.`,
    ),
    message(
      7,
      `Task id "${ID}/task-3" finished with result:\nDuration: 8s`,
    ),
  ];
  assertEquals(openShellCount(parseTranscript(jsonl(reported.slice(0, 7)))), 1);
  assertEquals(openShellCount(parseTranscript(jsonl(reported))), 0);
  const canceled = [
    ...LEFT_RUNNING,
    message(6, `Task id "${ID}/task-3" was canceled with result:`),
  ];
  assertEquals(openShellCount(parseTranscript(jsonl(canceled))), 0);
});

test("openShellCount leaves out timers and IsDaemon commands", () => {
  const steps = parseTranscript(jsonl([
    user(0, "go"),
    planner(1, [
      runCommand({ IsDaemon: true, CommandLine: "python3 -m http.server 0" }),
      { name: "schedule", args: { Duration: "3m" } },
      runCommand(),
    ]),
    running(2, 2, "python3 -m http.server 0"),
    running(3, 3, "Timer: 3m, Prompt: Check the report"),
    running(4, 4, "sleep 8"),
    "not json",
  ]));
  assertEquals(openShellCount(steps), 1);
});

// --- The script, run as agy does against a tmux server of its own ---

async function withPane(
  body: (
    fire: (event: string, data: object) => Promise<string>,
    options: () => Promise<Map<string, string>>,
    home: string,
  ) => Promise<void>,
  extraEnv: Record<string, string> = {},
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "agy-pane-status-"));
  const socket = join(dir, "tmux.sock");
  try {
    await run("tmux", [
      "-S",
      socket,
      "-f",
      "/dev/null",
      "new-session",
      "-d",
      "sleep 600",
    ]);
    const pane =
      (await run("tmux", ["-S", socket, "display-message", "-p", "#{pane_id}"]))
        .stdout.trim();
    // HOME keeps the hook's log out of the real one.
    const env = {
      HOME: dir,
      ...extraEnv,
      TMUX: `${socket},0,0`,
      TMUX_PANE: pane,
    };
    const fire = async (event: string, data: object) => {
      const r = await run(SCRIPT, [event], {
        env,
        stdin: JSON.stringify(data),
      });
      assertEquals(r.code, 0, r.stderr);
      return r.stdout;
    };
    const options = async () =>
      parseShowOptions(
        (await run("tmux", ["-S", socket, "show-options", "-p", "-t", pane]))
          .stdout,
      );
    await body(fire, options, env.HOME);
  } finally {
    await run("tmux", ["-S", socket, "kill-server"]);
    await rm(dir, { recursive: true, force: true });
  }
}

test("the script prints nothing, so agy keeps its own permission checks", async () => {
  await withPane(async (fire, options) => {
    const out = await fire("PreToolUse", {
      ...BASE,
      toolCall: { name: "run_command", args: { CommandLine: "make;" } },
    });
    assertEquals(out, "");
    assertEquals((await options()).get("@pane_current_tool_subject"), "make;");
  });
});

test("a turn left running shows its shell from the transcript, then resumes", async () => {
  await withPane(async (fire, options, home) => {
    const transcriptPath = join(home, "transcript_full.jsonl");
    const prompt = "Run sleep 8 in the background";
    await writeFile(transcriptPath, jsonl(LEFT_RUNNING.slice(0, 2)));
    const turn = { ...BASE, transcriptPath, lastUserInput: prompt };
    await fire("SessionStart", turn);
    await fire("PreInvocation", {
      ...turn,
      invocationNum: 0,
      initialNumSteps: 1,
    });
    const startedAt = (await options()).get("@pane_started_at");
    await writeFile(transcriptPath, jsonl(LEFT_RUNNING));
    await fire("Stop", {
      ...turn,
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: false,
    });
    let o = await options();
    assertEquals(o.get("@pane_status"), "running");
    assertEquals(o.get("@pane_background"), "shell 1");
    assertEquals(o.has("@agy_pane_status_lock"), false);

    await new Promise((r) => setTimeout(r, 1100));
    await fire("PostToolUse", {
      ...turn,
      toolCall: runCommand(),
      result: "Duration: 8s",
      error: "",
    });
    await fire("PreInvocation", {
      ...turn,
      invocationNum: 0,
      initialNumSteps: 6,
    });
    o = await options();
    assertEquals(o.get("@pane_status"), "running");
    assertEquals(o.has("@pane_background"), false);
    assertEquals(o.get("@pane_prompt"), prompt);
    assertEquals(o.get("@pane_started_at"), startedAt);

    await fire("Stop", {
      ...turn,
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
    });
    assertEquals((await options()).get("@pane_status"), "idle");

    const log = (await readFile(
      join(home, ".gemini/antigravity-cli/logs/agy-pane-status.log"),
      "utf8",
    )).trim().split("\n").map((l) => JSON.parse(l));
    assertEquals(log.map((r) => r.event), [
      "SessionStart",
      "PreInvocation",
      "Stop",
      "PostToolUse",
      "PreInvocation",
      "Stop",
    ]);
    assertEquals(log[2].open_shells, 1);
    assertEquals(log[4].user_prompt, false);
    assertEquals(log.every((r) => r.lock === "held"), true);
    assertEquals(JSON.stringify(log).includes(prompt), false);
  });
});

test("subagents starting at once are all kept (pane lock)", async () => {
  await withPane(async (fire, options) => {
    await fire("PreInvocation", {
      ...BASE,
      invocationNum: 0,
      lastUserInput: "x",
    });
    const ids = ["a", "b", "c", "d"].map((c) => `${c.repeat(8)}-1111`);
    await Promise.all(
      ids.map((id) =>
        fire("SessionStart", { ...SUB_BASE, conversationId: id })
      ),
    );
    const o = await options();
    assertEquals(
      (o.get("@pane_subagents") ?? "").split("|").sort(),
      ids.map((id) => `subagent:${id}`),
    );
    assertEquals(o.get("@pane_session_id"), ID);
    assertEquals(o.has("@agy_pane_status_lock"), false);
  });
}, 30_000);

test("the script leaves the pane's state alone for a subagent's turns", async () => {
  await withPane(async (fire, options) => {
    await fire("PreInvocation", {
      ...BASE,
      invocationNum: 0,
      lastUserInput: "parent",
    });
    await fire("PreToolUse", {
      ...SUB_BASE,
      toolCall: { name: "send_message", args: {} },
    });
    await fire("Stop", {
      ...SUB_BASE,
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
    });
    const o = await options();
    assertEquals(o.get("@pane_status"), "running");
    assertEquals(o.get("@pane_session_id"), ID);
    assertEquals(o.has("@pane_current_tool"), false);
  });
});

test("Stop starts the quota refresh in the background", async () => {
  const home = await mkdtemp(join(tmpdir(), "agy-pane-status-home-"));
  try {
    await mkdir(join(home, "bin"));
    await writeFile(
      join(home, "bin", "agy"),
      `#!/bin/sh\nprintf '%s' '${
        JSON.stringify({
          status: "SUCCESS",
          command: {
            data: {
              groups: [{
                buckets: [{
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: 0.5,
                  reset_time: "2099-01-01T00:00:00Z",
                }],
              }],
            },
          },
        })
      }'\n`,
    );
    await chmod(join(home, "bin", "agy"), 0o755);
    await withPane(async (fire) => {
      await fire("Stop", { ...BASE, terminationReason: "NO_TOOL_CALL" });
      let usage = null;
      for (let i = 0; i < 50 && usage === null; i++) {
        await new Promise((r) => setTimeout(r, 100));
        usage = await readAgentUsage(home, "agy-gemini");
      }
      assertEquals(usage?.windows[0]?.usedPct, 50);
    }, { HOME: home, PATH: `${join(home, "bin")}:${process.env.PATH}` });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("the log records no line for an agy run outside tmux", async () => {
  const home = await mkdtemp(join(tmpdir(), "agy-pane-status-nopane-"));
  try {
    const r = await run(SCRIPT, ["Stop"], {
      env: { HOME: home, TMUX_PANE: "" },
      stdin: JSON.stringify(BASE),
    });
    assertEquals(r.code, 0);
    const log = await readFile(
      join(home, ".gemini/antigravity-cli/logs/agy-pane-status.log"),
      "utf8",
    ).catch(() => "");
    assertEquals(log, "");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
