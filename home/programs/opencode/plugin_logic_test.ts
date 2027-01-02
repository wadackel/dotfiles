import { assertEquals } from "@std/assert";
import { test } from "bun:test";
import {
  diffOps,
  leadingSkill,
  type Message,
  paneOptions,
  type PaneView,
  runClients,
  serverWatch,
  type SessionView,
  vocabDigestFor,
} from "./plugin_logic.ts";
import { ALL_PANE_OPTIONS_FOR_OPENCODE } from "../tmux/shared/pane-shared.ts";

const ID = "ses_d315484d9ffeVkV50QtZO4g5Fe";

function session(over: Partial<SessionView> = {}): SessionView {
  return { running: false, permissions: 0, forms: 0, messages: [], ...over };
}

function view(over: Partial<PaneView> = {}): PaneView {
  return {
    sessionId: ID,
    cwd: "/repo",
    sessions: [session()],
    jobs: [],
    servers: new Set(),
    globalForms: 0,
    otherTabs: [],
    ...over,
  };
}

function user(text: string, created = 1_700_000_000_000): Message {
  return { type: "user", text, time: { created } };
}

function idle(outcome: string, message?: string): Message {
  return { type: "idle", outcome, error: message ? { message } : undefined };
}

function tool(name: string, status: string): Message {
  return {
    type: "assistant",
    content: [{ type: "tool", name, state: { status } }],
  };
}

function state(over: Partial<PaneView>): (string | undefined)[] {
  const options = paneOptions(view(over));
  return [options["@pane_status"], options["@pane_wait_reason"]];
}

// --- status ---

test("status: a permission request waits, also while other tools run", () => {
  const messages = [user("go"), tool("read", "running")];
  assertEquals(
    state({ sessions: [session({ running: true, permissions: 1, messages })] }),
    ["waiting", "permission"],
  );
});

test("status: a question waits although the session is still running", () => {
  assertEquals(state({ sessions: [session({ running: true, forms: 1 })] }), [
    "waiting",
    "question",
  ]);
  assertEquals(state({ sessionId: undefined, sessions: [], globalForms: 1 }), [
    "waiting",
    "question",
  ]);
});

test("status: a subagent's request and work count for the parent", () => {
  const parent = session({ messages: [user("go"), idle("succeeded")] });
  assertEquals(state({ sessions: [parent, session({ permissions: 1 })] }), [
    "waiting",
    "permission",
  ]);
  assertEquals(state({ sessions: [parent, session({ running: true })] }), [
    "running",
    undefined,
  ]);
});

test("status: a failed turn stays an error until the next prompt", () => {
  const failed = [user("go"), idle("failed", "model not found")];
  const error = ["error", "model not found"];
  assertEquals(state({ sessions: [session({ messages: failed })] }), error);
  assertEquals(
    state({
      sessions: [
        session({ messages: [...failed, { type: "model-selected" }] }),
      ],
    }),
    error,
  );
  assertEquals(
    state({ sessions: [session({ messages: [...failed, user("retry")] })] }),
    ["idle", undefined],
  );
});

test("status: an interrupted or finished turn is idle", () => {
  for (const outcome of ["interrupted", "succeeded"]) {
    assertEquals(
      state({ sessions: [session({ messages: [user("go"), idle(outcome)] })] }),
      ["idle", undefined],
    );
  }
});

test("status: another tab shows only when this session has nothing to say", () => {
  const busy = { busy: true, attention: false };
  const asking = { busy: true, attention: true };
  const failed = session({ messages: [user("go"), idle("failed", "boom")] });
  assertEquals(state({ otherTabs: [busy] }), ["running", undefined]);
  assertEquals(state({ sessions: [failed], otherTabs: [busy] }), [
    "error",
    "boom",
  ]);
  assertEquals(
    state({ sessions: [session({ running: true })], otherTabs: [asking] }),
    ["waiting", "another tab"],
  );
  assertEquals(
    state({ sessions: [session({ permissions: 1 })], otherTabs: [asking] }),
    ["waiting", "permission"],
  );
});

test("status: background work left by a finished turn keeps the pane running", () => {
  const job = (id: string, kind: string, status = "running") => ({
    id,
    kind,
    status,
  });
  const shown = (over: Partial<PaneView>) => {
    const options = paneOptions(view(over));
    return [options["@pane_status"], options["@pane_background"]];
  };
  const done = session({ messages: [user("go"), idle("succeeded")] });
  const jobs = [job("a", "shell"), job("b", "shell"), job("c", "subagent")];

  assertEquals(shown({ sessions: [done], jobs }), [
    "running",
    "shell 2 · agent 1",
  ]);
  // A server is left for the user, who can go on.
  assertEquals(
    shown({ sessions: [done], jobs, servers: new Set(["a", "b"]) }),
    ["running", "agent 1"],
  );
  assertEquals(
    shown({ jobs: [job("a", "shell")], servers: new Set(["a"]) }),
    ["idle", undefined],
  );
  assertEquals(shown({ jobs: [job("a", "shell", "completed")] }), [
    "idle",
    undefined,
  ]);
  // A turn under way shows its tool, not what runs behind it.
  assertEquals(shown({ sessions: [session({ running: true })], jobs }), [
    "running",
    undefined,
  ]);
  const failed = session({ messages: [user("go"), idle("failed", "boom")] });
  assertEquals(shown({ sessions: [failed], jobs }), ["error", undefined]);
  assertEquals(shown({ sessions: [session({ permissions: 1 })], jobs }), [
    "waiting",
    undefined,
  ]);
});

// --- options ---

test("paneOptions: the home screen is an idle opencode without a session", () => {
  assertEquals(
    paneOptions(view({ sessionId: undefined, sessions: [] })),
    {
      "@pane_agent": "opencode",
      "@pane_status": "idle",
      "@pane_wait_reason": undefined,
      "@pane_cwd": "/repo",
      "@pane_background": undefined,
    },
  );
});

test("paneOptions: prompt, times and tools come from the messages", () => {
  const options = paneOptions(view({
    sessions: [
      session({
        running: true,
        messages: [
          user("first"),
          tool("bash", "running"),
          idle("interrupted"),
          user("second\x1b prompt", 1_700_000_100_000),
          tool("read", "completed"),
          tool("edit", "running"),
        ],
      }),
      session({
        messages: [{
          type: "assistant",
          time: { completed: 1_700_000_200_000 },
        }],
      }),
    ],
  }));
  assertEquals(options["@pane_session_id"], ID);
  assertEquals(options["@pane_prompt"], "second prompt");
  assertEquals(options["@pane_started_at"], "1700000100");
  assertEquals(options["@pane_last_activity_at"], "1700000200");
  assertEquals(options["@pane_current_tool"], "edit");
  assertEquals(options["@pane_last_tool"], "read");
});

test("paneOptions: a tool cut off in an earlier turn is not current", () => {
  const messages = [user("a"), tool("bash", "running"), idle("interrupted")];
  const at = (running: boolean) =>
    paneOptions(view({
      sessions: [session({ running, messages: [...messages, user("b")] })],
    }))["@pane_current_tool"];
  assertEquals(at(true), undefined);
  assertEquals(at(false), undefined);
});

test("paneOptions: a session id outside the allowlist is not written", () => {
  const options = paneOptions(view({ sessionId: "../x" }));
  assertEquals(options["@pane_session_id"], undefined);
  assertEquals(options["@pane_status"], "idle");
});

// --- diffOps ---

test("diffOps: the first write covers every key, later ones the changes", () => {
  const first = { "@pane_status": "error", "@pane_wait_reason": "boom" };
  assertEquals(
    diffOps(undefined, first).map((op) => op.key),
    [...ALL_PANE_OPTIONS_FOR_OPENCODE],
  );
  assertEquals(diffOps(first, { ...first }), []);
  assertEquals(diffOps(first, { "@pane_status": "idle" }), [
    { kind: "set", key: "@pane_status", value: "idle" },
    { kind: "unset", key: "@pane_wait_reason" },
  ]);
});

// --- serverWatch ---

test("serverWatch: finds a server that opens its port later, then stops asking", async () => {
  let at = 0;
  let listening: number[] = [];
  const asked: (readonly number[])[] = [];
  const among = serverWatch((pids) => {
    asked.push(pids);
    return Promise.resolve(listening);
  }, () => at);
  const settle = () => new Promise((r) => setTimeout(r));
  const shells = [{ id: "a", pid: 1 }, { id: "gone" }];

  assertEquals([...among(shells)], []);
  await settle();
  among(shells);
  assertEquals(asked, [[1]]);

  // A shell not seen before is checked at once.
  among([...shells, { id: "b", pid: 2 }]);
  await settle();
  assertEquals(asked, [[1], [1, 2]]);

  listening = [1];
  at = 5000;
  among(shells);
  await settle();
  assertEquals([...among(shells)], ["a"]);
  at = 10_000;
  among(shells);
  assertEquals(asked.length, 3);
});

test("serverWatch: a failed check is tried again", async () => {
  let at = 0;
  let calls = 0;
  const among = serverWatch(() => {
    calls++;
    return calls === 1
      ? Promise.reject(new Error("lsof"))
      : Promise.resolve([1]);
  }, () => at);
  const shells = [{ id: "a", pid: 1 }];
  among(shells);
  await new Promise((r) => setTimeout(r));
  at = 5000;
  among(shells);
  await new Promise((r) => setTimeout(r));
  assertEquals([...among(shells)], ["a"]);
});

// --- runClients ---

const BEFORE = "Fri Jan  1 09:46:00 2027";
const AFTER = "Fri Jan  1 09:48:00 2027";
const createdMs = Date.parse("Fri Jan  1 09:47:00 2027");

function clients(
  agent: string | undefined,
  rows: readonly [started: string, args: string][],
): number[] {
  const ps = rows.map(([at, args], i) => `  ${i} ttys001  ${at}     ${args}`);
  return runClients(ps.join("\n"), { id: ID, agent, createdMs })
    .map((client) => client.pid);
}

test("runClients: finds `opencode run`, not the TUI, server or wrappers", () => {
  assertEquals(
    clients(undefined, [
      [BEFORE, "opencode run fix it"],
      [BEFORE, "/nix/store/x/bin/.opencode-wrapped --print-logs run fix it"],
      [BEFORE, "opencode --log-level debug run fix it"],
      [BEFORE, "opencode run explain the --agent flag"],
      [BEFORE, "opencode acp"],
      [BEFORE, "opencode"],
      [BEFORE, "/nix/store/x/bin/.opencode-wrapped serve --service"],
      [BEFORE, "timeout 15 opencode run fix it"],
    ]),
    [0, 1, 2, 3, 4],
  );
});

test("runClients: a session with an agent needs a client that names it", () => {
  assertEquals(
    clients("build", [
      [BEFORE, "opencode run --agent build a"],
      [BEFORE, "opencode run about --agent x --agent=build"],
      [AFTER, "opencode run --agent build a session of its own"],
      [BEFORE, "opencode run c"],
      [AFTER, `opencode run -s ${ID} go on`],
      [AFTER, `opencode run --session=${ID} go on`],
      [AFTER, "opencode run --agent build -c go on"],
      [AFTER, "opencode run --continue go on"],
      [AFTER, "opencode run -s ses_origin --fork go on"],
    ]),
    [0, 1, 4, 5, 6, 7, 8],
  );
});

test("runClients: tells a client without a terminal", () => {
  const ps = [
    `  101 ??       ${BEFORE}     opencode run a`,
    `  102 ttys001  ${BEFORE}     opencode run b`,
  ].join("\n");
  assertEquals(runClients(ps, { id: ID, createdMs }), [
    { pid: 101, hasTerminal: false },
    { pid: 102, hasTerminal: true },
  ]);
});

// --- leadingSkill ---

test("leadingSkill: names the skill a prompt opens with", () => {
  const ids = ["do", "do-more", "plugin:do"];
  const found = (text: string) => leadingSkill(text, ids);
  assertEquals(found("@do agentowerへopencodeの対応を追加してほしい"), "do");
  assertEquals(found("\n @do\nfix it"), "do");
  assertEquals(found("@doで直して"), "do");
  assertEquals(found("@do: fix it"), "do");
  assertEquals(found("@do-more fix it"), "do-more");
  assertEquals(found("@plugin:do fix it"), "plugin:do");
});

test("leadingSkill: leaves other mentions alone", () => {
  for (
    const text of [
      "please @do this",
      "/do fix it",
      "do fix it",
      "@nobody hello",
      "@do/notes.md is wrong",
      "@do.md is wrong",
      "@document it",
      "@ do",
      "",
    ]
  ) assertEquals(leadingSkill(text, ["do"]), undefined, text);
});

// --- vocabDigestFor ---

test("vocabDigestFor builds the digest once per session", async () => {
  const cache = new Map<string, Promise<string>>();
  let builds = 0;
  const build = () => Promise.resolve(`digest ${++builds}`);
  assertEquals(
    await Promise.all([
      vocabDigestFor(cache, "s1", undefined, build),
      vocabDigestFor(cache, "s1", undefined, build),
    ]),
    ["digest 1", "digest 1"],
  );
  assertEquals(await vocabDigestFor(cache, "s2", undefined, build), "digest 2");
  assertEquals(builds, 2);
});

test("vocabDigestFor does nothing when VOCAB_DIGEST=off", async () => {
  let builds = 0;
  const build = () => Promise.resolve(`digest ${++builds}`);
  assertEquals(await vocabDigestFor(new Map(), "s1", "off", build), "");
  assertEquals(builds, 0);
});
