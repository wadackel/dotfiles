import { test } from "bun:test";
import {
  assertMemoFailurePaths,
  assertMemoPublication,
  assertReservationDoesNotDelayMemo,
  createMemoFixture,
  FIXTURE_TASK,
  waitUntil,
} from "../../agents/memo/memo-test-fixture.ts";
import {
  assert,
  assertEquals,
  assertFalse,
  assertStringIncludes,
} from "@std/assert";
import { spawn } from "node:child_process";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../agents/lib/proc.ts";
import {
  buildLLMInput,
  countNonNoiseUserMessages,
  countToolUses,
  countUserMessages,
  extractTurns,
  extractUserTexts,
  heuristicSummary,
  nextSummaryStep,
  proposeVocab,
  summaryIntervalMs,
} from "./claude-memo.ts";
import { resolveRepoName } from "../../agents/memo/memo-shared.ts";
import { readSessionSummary } from "../../agents/memo/summary-cache.ts";
import {
  beginSummaryPublication,
  publishSummary,
} from "../../agents/memo/summary-publisher.ts";

const unflushedShortTurn = [
  { type: "user", message: { content: "今何時？" } },
  {
    type: "assistant",
    message: { content: [{ type: "tool_use", name: "Bash" }] },
  },
  {
    type: "user",
    message: { content: [{ type: "tool_result", content: "22:51" }] },
  },
].map((entry) => JSON.stringify(entry)).join("\n") + "\n";

test(
  "empty input: waits for the final response without adding duplicate model calls",
  async () => {
    const f = await createMemoFixture("claude");
    let first: ReturnType<typeof f.invoke> | undefined;
    try {
      await writeFile(f.transcript, unflushedShortTurn);
      first = f.invoke();
      await waitUntil(async () => {
        const log = await readFile(
          join(f.env.TMPDIR, "claude-memo.log"),
          "utf8",
        ).catch(() => "");
        return log.includes("WAIT: empty summary input") ||
          (await f.calls()).length > 0;
      }, "empty input observation");
      assertEquals((await f.calls()).length, 0);
      assertEquals((await f.invoke()).code, 0);
      assertEquals((await f.calls()).length, 0);
      await appendFile(
        f.transcript,
        JSON.stringify({
          type: "assistant",
          message: {
            content: [{ type: "text", text: "現在の時刻は22時51分です。" }],
          },
        }) + "\n",
      );
      assertEquals((await first).code, 0);
      const calls = await f.calls();
      assertEquals(calls.length, 1);
      assertStringIncludes(
        calls[0].stdin,
        "[Last assistant response]\n現在の時刻は22時51分です。",
      );
      assertEquals(await readSessionSummary(f.id), FIXTURE_TASK);
      assertEquals((await f.invoke()).code, 0);
      assertEquals((await f.calls()).length, 1);
    } finally {
      await first;
      await f.cleanup();
    }
  },
  10000,
);

test(
  "empty input: timeout keeps the heuristic and previous cache without inference",
  async () => {
    const f = await createMemoFixture("claude");
    try {
      await writeFile(f.transcript, unflushedShortTurn);
      await publishSummary(
        await beginSummaryPublication(f.id),
        "前回の有効な要約",
      );
      assertEquals((await f.invoke()).code, 0);
      assertEquals((await f.calls()).length, 0);
      assertStringIncludes(await readFile(f.daily, "utf8"), "Bash: 1 を使用");
      assertEquals(await readSessionSummary(f.id), "前回の有効な要約");
      assertEquals((await f.invoke()).code, 0);
      assertEquals((await f.calls()).length, 0);
    } finally {
      await f.cleanup();
    }
  },
  10000,
);

test(
  "empty input: a vanished transcript does not start inference",
  async () => {
    const f = await createMemoFixture("claude");
    let first: ReturnType<typeof f.invoke> | undefined;
    try {
      await writeFile(f.transcript, unflushedShortTurn);
      first = f.invoke();
      await waitUntil(async () => {
        const log = await readFile(
          join(f.env.TMPDIR, "claude-memo.log"),
          "utf8",
        ).catch(() => "");
        return log.includes("WAIT: empty summary input") ||
          (await f.calls()).length > 0;
      }, "empty input observation");
      assertEquals((await f.calls()).length, 0);
      await rm(f.transcript);
      assertEquals((await first).code, 0);
      assertEquals((await f.calls()).length, 0);
      assertEquals(await readSessionSummary(f.id), null);
    } finally {
      await first;
      await f.cleanup();
    }
  },
  10000,
);

test(
  "claude memo cache: existing request and result are reused",
  () =>
    assertMemoPublication(
      "claude",
      "2c64e68410228788aeab1547bb4c65cc2772ce851c2e2aa2a294bfc5ce9bfef2",
    ),
  10000,
);
test(
  "claude memo cache: missing daily and failed provider keep existing behavior",
  () => assertMemoFailurePaths("claude"),
  10000,
);
test(
  "claude memo cache: reservation never delays existing effects",
  () => assertReservationDoesNotDelayMemo("claude"),
  10000,
);

test("nextSummaryStep: spaces calls by the interval and skips when nothing is new", () => {
  const min = 60_000;
  const now = 100 * min;
  const at = (lastRunAtMs?: number) => ({ userMessageCount: 4, lastRunAtMs });
  assertEquals(nextSummaryStep(null, 1, now, 10 * min), "run");
  assertEquals(nextSummaryStep(at(now - min), 4, now, 10 * min), "skip");
  assertEquals(nextSummaryStep(at(now - 30 * min), 3, now, 10 * min), "skip");
  assertEquals(nextSummaryStep(at(), 5, now, 10 * min), "run");
  assertEquals(nextSummaryStep(at(now - min), 5, now, 10 * min), "defer");
  assertEquals(nextSummaryStep(at(now - 10 * min), 5, now, 10 * min), "run");
});

test("summaryIntervalMs: ten minutes unless overridden", () => {
  assertEquals(summaryIntervalMs({}), 600_000);
  assertEquals(
    summaryIntervalMs({ CLAUDE_MEMO_SUMMARY_INTERVAL_SEC: "2" }),
    2000,
  );
  assertEquals(
    summaryIntervalMs({ CLAUDE_MEMO_SUMMARY_INTERVAL_SEC: "x" }),
    600_000,
  );
  assertEquals(
    summaryIntervalMs({ CLAUDE_MEMO_SUMMARY_INTERVAL_SEC: "" }),
    600_000,
  );
});

test(
  "pacing: Stops inside the gap are caught up once, after the hook has exited",
  async () => {
    const f = await createMemoFixture("claude");
    const env = { CLAUDE_MEMO_SUMMARY_INTERVAL_SEC: "2" };
    const turn = (user: string, answer: string) =>
      [
        { type: "user", message: { content: user } },
        {
          type: "assistant",
          message: { content: [{ type: "text", text: answer }] },
        },
      ].map((e) => JSON.stringify(e)).join("\n") + "\n";
    const memoLog = () =>
      readFile(join(f.env.TMPDIR, "claude-memo.log"), "utf8").catch(() => "");
    let catchUpPid: number | undefined;
    try {
      assertEquals((await f.invoke(env)).code, 0);
      await f.completed();
      assertEquals((await f.calls()).length, 1);

      await appendFile(
        f.transcript,
        turn("三つ目の依頼を進めてください", "三つ目に対応しました。"),
      );
      assertEquals((await f.invoke(env)).code, 0);
      assertStringIncludes(await memoLog(), "DEFER: catch-up started");
      await appendFile(
        f.transcript,
        turn("四つ目の依頼を進めてください", "四つ目に対応しました。"),
      );
      assertEquals((await f.invoke(env)).code, 0);
      assertStringIncludes(await memoLog(), "DEFER: catch-up already waiting");
      assertEquals((await f.calls()).length, 1);

      await waitUntil(
        async () => (await f.calls()).length === 2,
        "catch-up call",
        8000,
      );
      const calls = await f.calls();
      assertStringIncludes(calls[1].stdin, "四つ目に対応しました。");
      catchUpPid = (calls[1] as { parentPid?: number }).parentPid;
      await waitUntil(
        async () => {
          try {
            process.kill(catchUpPid!, 0);
            return false;
          } catch {
            return true;
          }
        },
        "catch-up exit",
        8000,
      );
      assertEquals((await f.calls()).length, 2);
    } finally {
      await f.cleanup();
    }
  },
  25000,
);

test(
  "pacing: the catch-up outlives the hook's process group and keeps the reply off argv",
  async () => {
    const f = await createMemoFixture("claude");
    const env = { ...f.env, CLAUDE_MEMO_SUMMARY_INTERVAL_SEC: "2" };
    const script = join(import.meta.dirname, "claude-memo.ts");
    const secret = "LAST-REPLY-MUST-NOT-REACH-ARGV";
    const payload = JSON.stringify({
      session_id: f.id.sessionId,
      transcript_path: f.transcript,
      cwd: f.cwd,
      last_assistant_message: secret,
    });
    try {
      assertEquals((await f.invoke(env)).code, 0);
      await f.completed();
      await appendFile(
        f.transcript,
        JSON.stringify({
          type: "user",
          message: { content: "続きを進めてください" },
        }) +
          "\n",
      );
      // A process group of its own, like a session that SessionEnd or a closed
      // pane ends as a whole.
      const hook = spawn(script, [], {
        env,
        detached: true,
        stdio: ["pipe", "ignore", "ignore"],
      });
      hook.stdin!.end(payload);
      await new Promise((resolve) => hook.on("close", resolve));
      const ps = await run("ps", ["-axo", "pgid=,command="]);
      const line = ps.stdout.split("\n").find((l) =>
        l.includes("--catch-up") && l.includes(f.id.sessionId)
      );
      assert(line, "catch-up process not found");
      assertFalse(line.includes(secret));
      assertFalse(line.trim().startsWith(`${hook.pid} `));
      try {
        process.kill(-hook.pid!, "SIGKILL");
      } catch {
        // the group may already be empty
      }
      await waitUntil(
        async () => (await f.calls()).length === 2,
        "catch-up call after the group was killed",
        8000,
      );
    } finally {
      await waitUntil(
        async () => {
          const ps = await run("ps", ["-axo", "command="]);
          return !ps.stdout.includes(f.id.sessionId);
        },
        "catch-up exit",
        8000,
      );
      await f.cleanup();
    }
  },
  25000,
);

// Shared helpers (resolveRepoName, escapeObsidianSyntax, parseLLMOutput,
// upsertDailyNote, debounceStatePath, etc.) are tested in
// home/programs/agents/memo/memo-shared_test.ts.
//
// Below covers the Claude transcript-shape parser (isMeta filtering,
// NOISE_PATTERNS coverage, heuristicSummary fallback).

test("claude-memo: shared helpers covered by memo-shared_test.ts", () => {
  assertEquals(resolveRepoName("/tmp/repo", "/tmp/repo/.git"), "repo");
});

const userEntry = (content: string, isMeta = false) => ({
  type: "user",
  isMeta,
  message: { role: "user", content },
});

const assistantEntry = (text: string) => ({
  type: "assistant",
  message: {
    role: "assistant",
    content: [{ type: "text", text }],
  },
});

test("buildLLMInput: leads with the last response and omits tool counts", () => {
  const toolUse = {
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", name: "Bash" }],
    },
  };
  const input = buildLLMInput([
    userEntry("この不具合の原因を調査して"),
    assistantEntry("最初の応答"),
    toolUse,
    assistantEntry("最終報告"),
  ]);
  assertEquals(input.startsWith("[Last assistant response]\n最終報告"), true);
  assertStringIncludes(input, "この不具合の原因を調査して");
  assertEquals(input.includes("Bash"), false);
});

test("extractUserTexts: skips isMeta:true entries", () => {
  const entries = [
    userEntry("<local-command-caveat>Caveat: ...</local-command-caveat>", true),
    userEntry("real user prompt"),
  ];
  assertEquals(extractUserTexts(entries), ["real user prompt"]);
});

test("extractUserTexts: drops the desktop app's <system-reminder> ahead of the prompt", () => {
  const reminder =
    "<system-reminder>\nYou are operating in a git worktree.\nWorktree path: /w\n</system-reminder>\n\n";
  const entries = [
    {
      type: "user",
      message: {
        content: [
          { type: "text", text: reminder },
          { type: "text", text: "サインインした" },
        ],
      },
    },
    { type: "user", message: { content: `${reminder}続きをお願いします` } },
  ];
  assertEquals(extractUserTexts(entries), [
    "サインインした",
    "続きをお願いします",
  ]);
  assertEquals(heuristicSummary(entries), "サインインした");
  assertEquals(extractTurns(entries).map((t) => t.text), [
    "サインインした",
    "続きをお願いします",
  ]);
});

test("heuristicSummary: returns empty when only isMeta caveat and no assistant text", () => {
  const entries = [
    userEntry("<local-command-caveat>Caveat: ...</local-command-caveat>", true),
  ];
  assertEquals(heuristicSummary(entries), "");
});

test("heuristicSummary: excludes <command-name>-first slash command entries", () => {
  const slashCommand =
    "<command-name>/add-dir</command-name>\n<command-message>add-dir</command-message>\n<command-args>~/some/path</command-args>";
  const entries = [
    userEntry(slashCommand),
    assistantEntry("assistant response"),
  ];
  assertEquals(heuristicSummary(entries), "assistant response");
});

test("heuristicSummary: excludes <local-command-stdout> entries", () => {
  const entries = [
    userEntry("<local-command-stdout>some shell output</local-command-stdout>"),
    assistantEntry("assistant response"),
  ];
  assertEquals(heuristicSummary(entries), "assistant response");
});

test("heuristicSummary: excludes <task-notification> entries", () => {
  const entries = [
    userEntry("<task-notification>agent done</task-notification>"),
    assistantEntry("assistant response"),
  ];
  assertEquals(heuristicSummary(entries), "assistant response");
});

test("heuristicSummary: falls through caveat to real user prompt", () => {
  const entries = [
    userEntry("<local-command-caveat>Caveat: ...</local-command-caveat>", true),
    userEntry("実際にやりたいこと: バグ調査したい"),
  ];
  assertEquals(heuristicSummary(entries), "実際にやりたいこと: バグ調査したい");
});

test("heuristicSummary: keeps prompts that mention Claude Code tags mid-text (anchor false-positive guard)", () => {
  const entries = [
    userEntry("バグ調査中に <command-name> について質問したい"),
  ];
  assertEquals(
    heuristicSummary(entries),
    "バグ調査中に <command-name> について質問したい",
  );
});

test("main: CLAUDE_MEMO_SKIP=1 short-circuits before touching state", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "tmp-"));
  const scriptPath = join(import.meta.dirname, "claude-memo.ts");

  const { code } = await run(scriptPath, [], {
    env: {
      CLAUDE_MEMO_SKIP: "1",
      TMPDIR: tmp,
      HOME: tmp,
      // Bun would otherwise leave its transpiler cache in the throwaway HOME.
      BUN_RUNTIME_TRANSPILER_CACHE_PATH:
        `${process.env.HOME}/Library/Caches/bun/@t@`,
    },
    stdin: "{}",
  });
  assertEquals(code, 0);

  const log = await readFile(`${tmp}/claude-memo.log`, "utf8");
  assertStringIncludes(log, "SKIP: CLAUDE_MEMO_SKIP=1");
});

test("main: a headless claude -p session (sdk-cli) is skipped", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "tmp-"));
  const scriptPath = join(import.meta.dirname, "claude-memo.ts");

  try {
    const { code } = await run(scriptPath, [], {
      env: {
        CLAUDE_MEMO_SKIP: "",
        CLAUDE_CODE_ENTRYPOINT: "sdk-cli",
        TMPDIR: tmp,
        HOME: tmp,
        BUN_RUNTIME_TRANSPILER_CACHE_PATH:
          `${process.env.HOME}/Library/Caches/bun/@t@`,
      },
      stdin: "{}",
    });
    assertEquals(code, 0);

    const log = await readFile(`${tmp}/claude-memo.log`, "utf8");
    assertStringIncludes(log, "SKIP: headless session");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("countUserMessages: excludes isMeta:true entries", () => {
  const entries = [
    userEntry("real prompt 1"),
    userEntry("<local-command-caveat>...</local-command-caveat>", true),
    userEntry("real prompt 2"),
    userEntry("<local-command-caveat>...</local-command-caveat>", true),
  ];
  assertEquals(countUserMessages(entries), 2);
});

test("countNonNoiseUserMessages: differs from countUserMessages by noise filtering", () => {
  const entries = [
    userEntry("ok"),
    userEntry("実装の質問が複数あります"),
  ];
  assertEquals(countUserMessages(entries), 2);
  assertEquals(countNonNoiseUserMessages(entries), 1);
});

test("countToolUses: counts assistant tool_use blocks only", () => {
  const entries = [
    userEntry("prompt"),
    {
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "working" },
          { type: "tool_use", name: "Bash" },
          { type: "tool_use", name: "Read" },
          { type: "tool_use" },
        ],
      },
    },
  ];
  assertEquals(countToolUses(entries), 2);
  assertEquals(countToolUses([userEntry("prompt")]), 0);
});

test("claude-memo: extractTurns keeps order and drops meta and noise", () => {
  const turns = extractTurns(
    [
      {
        type: "user",
        message: { role: "user", content: "gate の範囲を教えて" },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "どの計画ですか？" }],
        },
      },
      {
        type: "user",
        isMeta: true,
        message: { role: "user", content: "meta" },
      },
      { type: "user", message: { role: "user", content: "ok" } },
      {
        type: "user",
        message: {
          role: "user",
          content: [{ type: "text", text: "いま開いている計画のこと" }],
        },
      },
    ] as unknown as Parameters<typeof extractTurns>[0],
  );
  assertEquals(turns, [
    { role: "user", text: "gate の範囲を教えて" },
    { role: "assistant", text: "どの計画ですか？" },
    { role: "user", text: "いま開いている計画のこと" },
  ]);
});

test("claude-memo: a vocabulary module that fails to load does not throw", async () => {
  const previous = process.env.TMPDIR;
  const tmp = await mkdtemp(join(tmpdir(), "claude-memo-vocab-"));
  process.env.TMPDIR = tmp;
  try {
    await proposeVocab(
      {
        agent: "claude",
        sessionId: "s",
        cwd: "/tmp",
        repo: "r",
        turns: [],
      },
      () => Promise.reject(new Error("module not found")),
    );
    assertStringIncludes(
      await readFile(`${tmp}/claude-memo.log`, "utf8"),
      "VOCAB ERROR: Error: module not found",
    );
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    await rm(tmp, { recursive: true });
  }
});
