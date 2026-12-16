import { assertEquals, assertStringIncludes } from "@std/assert";
import { test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  assertMemoFailurePaths,
  assertMemoPublication,
  assertReservationDoesNotDelayMemo,
  createMemoFixture,
  waitUntil,
} from "../../agents/memo/memo-test-fixture.ts";
import {
  buildLLMInput,
  countPromptSteps,
  countToolUses,
  extractTurns,
  extractUserTexts,
  heuristicSummary,
  parseTranscript,
  type TranscriptStep,
  validateHookData,
} from "./agy-memo.ts";

const prompt = (text: string): TranscriptStep => ({
  type: "USER_INPUT",
  content:
    `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-17T01:26:11+09:00.\n</ADDITIONAL_METADATA>`,
});

// Shapes taken from agy 1.5.21's transcript_full.jsonl.
const steps: TranscriptStep[] = [
  prompt("/agy-customizations"),
  { type: "SYSTEM_MESSAGE", content: "The following is a <SYSTEM_MESSAGE>" },
  prompt("Agentower に agy の要約を出したい"),
  { type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file" }] },
  { type: "GENERIC", content: "Created At: 2026-12-17T01:05:00+09:00" },
  {
    type: "PLANNER_RESPONSE",
    tool_calls: [{ name: "read_file" }, { name: "run_command" }],
  },
  { type: "PLANNER_RESPONSE", content: "要約キャッシュに agy を足しました。" },
];

test("parseTranscript skips broken and non-object lines", () => {
  const raw = [
    JSON.stringify(prompt("hello there")),
    "{broken",
    "[1]",
    "",
    JSON.stringify({ type: "PLANNER_RESPONSE", content: "hi" }),
  ].join("\n");
  assertEquals(parseTranscript(raw).map((s) => s.type), [
    "USER_INPUT",
    "PLANNER_RESPONSE",
  ]);
});

test("user texts are the <USER_REQUEST> body without agy's metadata", () => {
  assertEquals(extractUserTexts(steps), [
    "/agy-customizations",
    "Agentower に agy の要約を出したい",
  ]);
});

test("counts and heuristic skip slash commands and read tool calls", () => {
  assertEquals(extractUserTexts(steps).length, 2);
  assertEquals(countToolUses(steps), 3);
  assertEquals(heuristicSummary(steps), "Agentower に agy の要約を出したい");
  assertEquals(
    heuristicSummary([{
      type: "PLANNER_RESPONSE",
      tool_calls: [{ name: "read_file" }],
    }]),
    "read_file: 1 を使用",
  );
});

test("LLM input and turns hold prompts and final answers only", () => {
  const input = buildLLMInput(steps);
  assertStringIncludes(input, "Agentower に agy の要約を出したい");
  assertStringIncludes(input, "要約キャッシュに agy を足しました。");
  assertEquals(input.includes("SYSTEM_MESSAGE"), false);
  assertEquals(input.includes("ADDITIONAL_METADATA"), false);
  assertEquals(extractTurns(steps), [
    { role: "user", text: "Agentower に agy の要約を出したい" },
    { role: "assistant", text: "要約キャッシュに agy を足しました。" },
  ]);
});

test("validateHookData takes agy's Stop payload and drops subagents", () => {
  const base = {
    conversationId: "b4293624-b099-45cc-9c54-af174646ccf9",
    cwd: "/tmp/x",
    transcriptPath: "/tmp/x/transcript_full.jsonl",
    terminationReason: "NO_TOOL_CALL",
  };
  assertEquals(validateHookData(base), {
    conversationId: base.conversationId,
    cwd: "/tmp/x",
    transcriptPath: base.transcriptPath,
  });
  assertEquals(
    validateHookData({ ...base, rootConversationId: base.conversationId })
      ?.conversationId,
    base.conversationId,
  );
  assertEquals(
    validateHookData({ ...base, rootConversationId: "other" }),
    null,
  );
  assertEquals(validateHookData({ ...base, transcriptPath: "" }), null);
  assertEquals(validateHookData({ ...base, conversationId: 1 }), null);
  assertEquals(validateHookData([]), null);
});

test(
  "agy memo cache: request and result reach the daily note and Agentower",
  () =>
    assertMemoPublication(
      "agy",
      "aa326d34aa23ac7072790cb629c391e0e8b78450f23a964d7efc7d7b5bb73629",
    ),
  10000,
);
test(
  "agy memo cache: missing daily and failed provider keep existing behavior",
  () => assertMemoFailurePaths("agy"),
  10000,
);
test(
  "agy memo cache: reservation never delays existing effects",
  () => assertReservationDoesNotDelayMemo("agy"),
  10000,
);

test("heuristic falls back to the first answer when every prompt is noise", () => {
  assertEquals(
    heuristicSummary([
      prompt("/do"),
      { type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file" }] },
      { type: "PLANNER_RESPONSE", content: "設定を読みました。" },
    ]),
    "設定を読みました。",
  );
});

test("a USER_INPUT without <USER_REQUEST> is not taken as a prompt", () => {
  const meta: TranscriptStep = {
    type: "USER_INPUT",
    content: "<ADDITIONAL_METADATA>\nsettings changed\n</ADDITIONAL_METADATA>",
  };
  assertEquals(extractUserTexts([meta]), []);
  assertEquals(countPromptSteps([meta]), 1);
});

const agyTranscript = (f: { transcript: string }) =>
  join(dirname(f.transcript), "transcript_full.jsonl");
const memoLog = (f: { env: { TMPDIR: string } }) =>
  readFile(join(f.env.TMPDIR, "agy-memo.log"), "utf8").catch(() => "");
const lines = (rows: TranscriptStep[]) =>
  rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

test(
  "agy memo worker: slash-command sessions with tools count, subagents do not",
  async () => {
    const slash = await createMemoFixture("agy");
    try {
      await writeFile(
        agyTranscript(slash),
        lines([
          prompt("/do"),
          { type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file" }] },
          { type: "PLANNER_RESPONSE", content: "設定を読みました。" },
        ]),
      );
      assertEquals((await slash.invoke()).code, 0);
      await waitUntil(
        async () => (await slash.calls()).length === 1,
        "slash session summarized",
      );
    } finally {
      await slash.cleanup();
    }
    const sub = await createMemoFixture("agy");
    try {
      await writeFile(
        agyTranscript(sub),
        lines([
          { type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file" }] },
          { type: "PLANNER_RESPONSE", content: "子エージェントの報告" },
        ]),
      );
      assertEquals((await sub.invoke()).code, 0);
      await waitUntil(
        async () => (await memoLog(sub)).includes("(subagent)"),
        "subagent skipped",
      );
      assertEquals((await sub.calls()).length, 0);
      assertEquals(
        (await readFile(sub.daily, "utf8")).includes(
          sub.id.sessionId.slice(0, 8),
        ),
        false,
      );
    } finally {
      await sub.cleanup();
    }
  },
  10000,
);

test(
  "agy memo worker: a Stop without a new prompt does not call the model again",
  async () => {
    const f = await createMemoFixture("agy");
    try {
      assertEquals((await f.invoke()).code, 0);
      await f.completed();
      assertEquals((await f.invoke()).code, 0);
      await waitUntil(
        async () => (await memoLog(f)).includes("WORKER DEBOUNCE: skip ("),
        "second worker debounced",
      );
      assertEquals((await f.calls()).length, 1);
    } finally {
      await f.cleanup();
    }
  },
  10000,
);
