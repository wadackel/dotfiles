import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  encodeProject,
  findInfoAsks,
  findLargeOutputs,
  findSearchRuns,
  main,
  parseTranscript,
} from "./session-waste.ts";

let n = 0;
const at = () => new Date(Date.UTC(2026, 11, 2, 9, 0, n++)).toISOString();

const call = (
  name: string,
  input: Record<string, unknown>,
  result: string,
  msgId = `msg_${n}`,
) => {
  const id = `toolu_${n}`;
  return [
    {
      type: "assistant",
      timestamp: at(),
      cwd: "/repo",
      message: {
        id: msgId,
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id, name, input }],
        usage: { output_tokens: 10, cache_read_input_tokens: 1000 },
      },
    },
    {
      type: "user",
      timestamp: at(),
      message: {
        content: [{ type: "tool_result", tool_use_id: id, content: result }],
      },
    },
  ];
};
const rg = (q: string) => call("Bash", { command: `rg -n "${q}" src` }, "");
const say = (text: string) => ({
  type: "assistant",
  timestamp: at(),
  message: {
    id: `msg_say_${n}`,
    stop_reason: "end_turn",
    content: [{ type: "text", text }],
    usage: {},
  },
});
const user = (text: string) => ({
  type: "user",
  timestamp: at(),
  message: { content: text },
});
const jsonl = (lines: unknown[]) =>
  lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
const parse = (lines: unknown[]) => parseTranscript(jsonl(lines), "main", null);

test("a run of six searches ending in a Read is reported; five are not", () => {
  const six = parse([
    user("go"),
    ...["a", "b", "c", "d", "e", "f"].flatMap(rg),
    ...call("Read", { file_path: "/repo/x.ts" }, "x"),
  ]);
  const runs = findSearchRuns(six);
  assertEquals(runs.length, 1);
  assertEquals(runs[0].searches.length, 6);
  assertEquals(runs[0].endedWith, "Read: /repo/x.ts");

  const five = parse([
    user("go"),
    ...["a", "b", "c", "d", "e"].flatMap(rg),
    ...call("Read", { file_path: "/repo/x.ts" }, "x"),
  ]);
  assertEquals(findSearchRuns(five).length, 0);
});

test("searches behind cd, env assignments and rtk still count; Grep and Glob count", () => {
  const t = parse([
    ...call("Bash", { command: "cd /repo && rg -n x" }, ""),
    ...call("Bash", { command: "FOO=1 fd y" }, ""),
    ...call("Bash", { command: "rtk grep -r z ." }, ""),
    ...call("Grep", { pattern: "w" }, ""),
    ...call("Glob", { pattern: "**/*.ts" }, ""),
    ...call("Bash", { command: "git grep v" }, ""),
  ]);
  assertEquals(findSearchRuns(t)[0]?.searches.length, 6);
});

test("large output carries its size into every later call until compaction", () => {
  const big = "x".repeat(40_000);
  const t = parse([
    ...call("Bash", { command: "npm test" }, big),
    ...call("Read", { file_path: "/repo/a.ts" }, "a"),
    ...call("Read", { file_path: "/repo/b.ts" }, "b"),
    { type: "system", subtype: "compact_boundary" },
    ...call("Read", { file_path: "/repo/c.ts" }, "c"),
    ...call("Bash", { command: "npm test" }, big),
  ]);
  const [first, second] = findLargeOutputs(t);
  assertEquals(first.tokens, 10_000);
  assertEquals(first.carriedTokens, 20_000);
  assertEquals(first.timesInTranscript, 2);
  assertEquals(second.carriedTokens, 0);
});

test("assistant lines that share a message id are one call", () => {
  const t = parse([
    ...call("Read", { file_path: "/repo/a.ts" }, "a", "msg_same"),
    ...call("Read", { file_path: "/repo/b.ts" }, "b", "msg_same"),
  ]);
  assertEquals(t.turns.length, 1);
  assertEquals(t.turns[0].tools.length, 2);
});

test("an ask for the user's output is found with the reply; a plain answer is not", () => {
  const t = parse([
    user("fix it"),
    say("ログが見られないので、`npm run dev` の出力を貼ってもらえますか？"),
    user("GET /a 503 retrying"),
    say("Done. Tests pass."),
  ]);
  const asks = findInfoAsks(t);
  assertEquals(asks.length, 1);
  assertStringIncludes(asks[0].ask, "貼ってもらえますか");
  assertEquals(asks[0].reply, "GET /a 503 retrying");
});

const withConfig = (fn: (config: string, cwd: string) => void) => {
  const config = mkdtempSync(join(tmpdir(), "session-waste-"));
  try {
    const cwd = "/work/team-repo";
    const project = join(config, "projects", encodeProject(cwd));
    mkdirSync(join(project, "s1", "subagents"), { recursive: true });
    writeFileSync(
      join(project, "s1.jsonl"),
      jsonl([
        { ...user("first task"), cwd },
        ...["a", "b", "c", "d", "e", "f"].flatMap(rg),
      ]),
    );
    writeFileSync(
      join(project, "s1", "subagents", "agent-x.jsonl"),
      jsonl([user("map it"), ...["a", "b", "c", "d", "e", "f"].flatMap(rg)]),
    );
    writeFileSync(
      join(project, "s1", "subagents", "agent-x.meta.json"),
      JSON.stringify({ agentType: "Explore", description: "Map it" }),
    );
    writeFileSync(
      join(project, "s2.jsonl"),
      jsonl([{ ...user("second task"), cwd }]),
    );
    fn(config, cwd);
  } finally {
    rmSync(config, { recursive: true, force: true });
  }
};

test("main reads the session in CLAUDE_CODE_SESSION_ID with its subagents, labeled by type", () =>
  withConfig((config, cwd) => {
    const r = main([], {
      CLAUDE_CONFIG_DIR: config,
      CLAUDE_CODE_SESSION_ID: "s1",
    }, cwd);
    assertEquals(r.code, 0);
    assertStringIncludes(r.out, '- subagent Explore "Map it" at');
    assertStringIncludes(r.out, "- main at");
  }));

test("main with --session overrides the environment, and --json is parseable", () =>
  withConfig((config, cwd) => {
    const r = main(["--session", "s2", "--json"], {
      CLAUDE_CONFIG_DIR: config,
      CLAUDE_CODE_SESSION_ID: "s1",
    }, cwd);
    assertEquals(r.code, 0);
    assertEquals(JSON.parse(r.out).searchRuns.length, 0);
  }));

test("main without a session, or with an unknown one, exits 2 and points at --list", () =>
  withConfig((config, cwd) => {
    const none = main([], { CLAUDE_CONFIG_DIR: config }, cwd);
    assertEquals(none.code, 2);
    assertStringIncludes(none.out, "--list");
    const unknown = main(
      ["--session", "nope"],
      { CLAUDE_CONFIG_DIR: config },
      cwd,
    );
    assertEquals(unknown.code, 2);
  }));

test("--list shows the project's sessions newest first and marks the current one", () =>
  withConfig((config, cwd) => {
    const r = main(["--list"], {
      CLAUDE_CONFIG_DIR: config,
      CLAUDE_CODE_SESSION_ID: "s2",
    }, cwd);
    assertEquals(r.code, 0);
    const lines = r.out.split("\n");
    assert(lines[0].startsWith("s2"), lines[0]);
    assertStringIncludes(lines[0], "(current)");
    assertStringIncludes(lines[1], "subagents: 1");
  }));

test("asking the user to decide is not an ask for missing information", () => {
  const t = parse([
    user("go"),
    say("コミットしてよいか教えてください。"),
    user("いいよ"),
  ]);
  assertEquals(findInfoAsks(t).length, 0);
});

test("a skill started with a slash command is listed with the skills loaded; a built-in command is not", () => {
  const config = mkdtempSync(join(tmpdir(), "session-waste-"));
  try {
    const cwd = "/work/repo";
    const project = join(config, "projects", encodeProject(cwd));
    mkdirSync(project, { recursive: true });
    writeFileSync(
      join(project, "s3.jsonl"),
      jsonl([
        { ...user("<command-name>/effort</command-name>"), cwd },
        user("<command-name>/do</command-name>"),
        user(
          "Base directory for this skill: /home/u/.claude/skills/do\n\n# /do",
        ),
        ...call("Skill", { skill: "writing" }, "ok"),
      ]),
    );
    const r = main(
      ["--session", "s3", "--json"],
      { CLAUDE_CONFIG_DIR: config },
      cwd,
    );
    assertEquals(JSON.parse(r.out).skillsUsed, ["do", "writing"]);
  } finally {
    rmSync(config, { recursive: true, force: true });
  }
});
