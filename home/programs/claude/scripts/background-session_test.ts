import "../../tmux/shared/without-asks-model.ts";
import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../agents/lib/proc.ts";
import { parkedClients, parseSessionEntry } from "./background-session.ts";
import {
  backgroundSessionOps,
  type PaneState,
  paneStateFrom,
  parseShowOptions,
} from "./claude-pane-status.ts";

const entry = (raw: object) => parseSessionEntry(JSON.stringify(raw))!;
const state = (overrides: Partial<PaneState>): PaneState => ({
  ...paneStateFrom(""),
  ...overrides,
});

test("parkedClients: the pane of the client parked on the job", () => {
  const entries = [
    entry({ pid: 10, sessionId: "old", parkedJobId: "j1", tmux: "0:@4.%4" }),
    entry({ pid: 11, sessionId: "other", tmux: "0:@5.%5" }),
    entry({ pid: 12, sessionId: "new", jobId: "j1" }),
  ];
  assertEquals(parkedClients(entries, "j1"), [{ pid: 10, pane: "%4" }]);
  assertEquals(parkedClients(entries, "j2"), []);
  assertEquals(parkedClients(entries, ""), []);
});

test("parkedClients: a client outside tmux has no pane", () => {
  assertEquals(parkedClients([entry({ pid: 1, parkedJobId: "j" })], "j"), []);
});

test("parseSessionEntry: a half-written or foreign file is skipped", () => {
  for (const raw of ["", "{", "null", "[]", '{"pid":"1"}']) {
    assertEquals(parseSessionEntry(raw), null, raw);
  }
});

test("backgroundSessionOps: a move in the middle of a turn keeps the state and the label", () => {
  const ops = backgroundSessionOps(
    "SessionStart",
    { session_id: "new", source: "fork" },
    state({ status: "running" }),
    new Map([
      ["@pane_session_id", "old"],
      ["@pane_user_label_session", "old"],
    ]),
  );
  assertEquals(ops, [
    { kind: "set", key: "@pane_agent", value: "claude" },
    { kind: "set", key: "@pane_session_id", value: "new" },
    { kind: "set", key: "@pane_user_label_session", value: "new" },
  ]);
});

test("backgroundSessionOps: a label of an earlier session is not revived by the move", () => {
  const ops = backgroundSessionOps(
    "SessionStart",
    { session_id: "new", source: "fork" },
    state({ status: "idle" }),
    new Map([
      ["@pane_session_id", "old"],
      ["@pane_user_label_session", "older"],
    ]),
  );
  assertEquals(ops.some((o) => o.key === "@pane_user_label_session"), false);
});

test("backgroundSessionOps: SessionEnd ends a running turn and leaves a wait for the user", () => {
  const end = (s: Partial<PaneState>) =>
    backgroundSessionOps(
      "SessionEnd",
      { session_id: "s" },
      state(s),
      new Map(),
    );
  assertEquals(end({ status: "running" })[0], {
    kind: "set",
    key: "@pane_status",
    value: "idle",
  });
  assertEquals(
    end({
      status: "waiting",
      waitReason: "permission",
      permissionAgents: "main",
    })[0],
    { kind: "set", key: "@pane_status", value: "idle" },
  );
  assertEquals(end({ status: "waiting", waitReason: "idle prompt" }), []);
  assertEquals(end({ status: "idle" }), []);
});

// The client's entry names the pane's own process, as a real client is one of
// its descendants.
async function withBackgroundSession(
  body: (t: {
    script: (
      name: string,
      args: string[],
      payload: object,
    ) => Promise<unknown>;
    options: () => Promise<Map<string, string>>;
    client: (pid: number) => Promise<void>;
  }) => Promise<void>,
): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "bg-session-test-"));
  // A socket per server: one named after the process was still held by the server
  // the previous test had just killed, and a busy machine failed the start.
  const tmux = (...argv: string[]) =>
    run("tmux", ["-S", join(home, "tmux"), ...argv]);
  assertEquals(
    (await tmux("-f", "/dev/null", "new-session", "-d", "-s", "t")).code,
    0,
  );
  try {
    const [pane, pid, socket] = (await tmux(
      "display",
      "-p",
      "-t",
      "t",
      "#{pane_id} #{pane_pid} #{socket_path}",
    )).stdout.trim().split(" ");
    const sessions = join(home, ".claude", "sessions");
    await mkdir(sessions, { recursive: true });
    const client = async (clientPid: number) =>
      await writeFile(
        join(sessions, "10.json"),
        JSON.stringify({
          pid: clientPid,
          sessionId: "aaaa",
          parkedJobId: "job1",
          tmux: `t:@0.${pane}`,
        }),
      );
    await client(Number(pid));
    await writeFile(
      join(sessions, "12.json"),
      JSON.stringify({ pid: 12, sessionId: "bbbb", jobId: "job1" }),
    );
    await tmux("set", "-p", "-t", pane, "@pane_session_id", "aaaa");
    await tmux("set", "-p", "-t", pane, "@pane_status", "waiting");
    await tmux("set", "-p", "-t", pane, "@pane_wait_reason", "idle prompt");
    await body({
      script: (name, args, payload) =>
        run(join(import.meta.dirname, name), args, {
          env: {
            TMUX_PANE: "",
            TMUX: `${socket},1,0`,
            HOME: home,
            CLAUDE_JOB_DIR: join(home, ".claude", "jobs", "job1"),
          },
          stdin: JSON.stringify(payload),
        }),
      options: async () =>
        parseShowOptions(
          (await tmux("show-options", "-p", "-t", pane)).stdout,
        ),
      client,
    });
  } finally {
    await tmux("kill-server");
    await rm(home, { recursive: true, force: true });
  }
}

const HOOK = "claude-pane-status.ts";

test(
  "a background session's hook and status line write to its client's pane (real tmux)",
  async () => {
    await withBackgroundSession(async ({ script, options }) => {
      await script(HOOK, ["UserPromptSubmit"], {
        session_id: "bbbb",
        prompt: "go",
      });
      await script("statusline.sh", [], {
        session_id: "bbbb",
        context_window: { used_percentage: 32, context_window_size: 1000000 },
      });
      const o = await options();
      assertEquals(o.get("@pane_status"), "running");
      assertEquals(o.get("@pane_session_id"), "bbbb");
      assertEquals(o.has("@pane_wait_reason"), false);
      assertEquals(o.get("@pane_context_used_pct"), "32");
    });
  },
  30_000,
);

test(
  "a claude -p the background session runs leaves the pane alone (real tmux)",
  async () => {
    await withBackgroundSession(async ({ script, options }) => {
      const before = await options();
      await script(HOOK, ["UserPromptSubmit"], { session_id: "cccc" });
      await script(HOOK, ["SessionEnd"], { session_id: "cccc" });
      assertEquals(await options(), before);
    });
  },
  30_000,
);

test(
  "an entry whose process is not in the pane is not trusted (real tmux)",
  async () => {
    await withBackgroundSession(async ({ script, options, client }) => {
      await client(process.pid);
      const before = await options();
      await script(HOOK, ["UserPromptSubmit"], { session_id: "bbbb" });
      assertEquals(await options(), before);
    });
  },
  30_000,
);
