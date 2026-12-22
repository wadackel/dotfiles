import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import {
  agentPid,
  type EndRequest,
  lossTexts,
  parseEndProcesses,
  planEnd,
} from "./end_session.ts";
import {
  PANE_SNAPSHOT_FORMAT,
  type PaneSnapshot,
  parsePaneSnapshot,
} from "./pane_row.ts";

const NOW = 1_000_000;

interface PaneSpec {
  pane: string;
  window: string;
  session?: string;
  command?: string;
  pid: number;
  agent?: string;
  status?: string;
  waitReason?: string;
  background?: string;
  backgroundUntil?: string;
  sessionId?: string;
  dead?: boolean;
  title?: string;
}

// Through the real parser, so a field the format moves breaks these tests.
function snapshot(p: PaneSpec): PaneSnapshot {
  const values: Record<string, string> = {
    "#{pane_id}": p.pane,
    "#{pane_pid}": p.dead ? "" : String(p.pid),
    "#{pane_dead}": p.dead ? "1" : "0",
    "#{window_id}": p.window,
    "#{session_name}": p.session ?? "main",
    "#{pane_active}": "1",
  };
  const named: Record<string, string | undefined> = {
    pane_current_command: p.command ?? "zsh",
    pane_title: p.title,
    "@pane_agent": p.agent,
    "@pane_status": p.status,
    "@pane_wait_reason": p.waitReason,
    "@pane_background": p.background,
    "@pane_background_until": p.backgroundUntil,
    "@pane_session_id": p.sessionId,
  };
  const line = PANE_SNAPSHOT_FORMAT.split("\x1f").map((field) => {
    const name = /:([@\w]+)\}$/.exec(field)?.[1];
    return values[field] ?? (name ? named[name] : undefined) ?? "";
  }).join("\x1f");
  const parsed = parsePaneSnapshot(line);
  if (!parsed) throw new Error(`unparsed: ${line}`);
  return parsed;
}

// pid ppid pgid tpgid comm: a shell (100) running claude (101), whose tool
// shell (102) runs another claude; an idle shell (200); a shell (300) with
// `just` in front; a shell (400) with only a background job.
const PS = `
  100     1   100   101 -zsh
  101   100   101   101 claude
  102   101   102     0 /bin/zsh
  103   102   102     0 claude
  200     1   200   200 -/bin/zsh
  300     1   300   301 -zsh
  301   300   301   301 /nix/store/x/bin/just
  400     1   400   400 -zsh
  401   400   401   400 tail
  600     1   600   604 -zsh
  601   600   601   604 zsh
  602   601   602   604 sleep
  604   601   604   604 claude
  700     1   700   700 claude
  800     1   800   801 -zsh
  801   800   801   801 node
  900     1   900   900 sh
  901   900   900   900 claude
  950     1   950   953 -zsh
  951   950   951   953 devbox
  952   951   952   953 zsh
  953   952   953   953 claude
  954   952   954   953 tail
  500     1   500   501 -zsh
  501   500   501   501 /nix/store/y/bin/.codex-wrapped
`;
const PROCS = parseEndProcesses(PS);

const CLAUDE: PaneSpec = {
  pane: "%1",
  window: "@1",
  command: ".claude-wrapped",
  pid: 100,
  agent: "claude",
  status: "idle",
  sessionId: "s1",
};
const SHELL: PaneSpec = { pane: "%2", window: "@2", pid: 200 };

const plan = (panes: PaneSpec[], request: Partial<EndRequest> = {}) =>
  planEnd(
    {
      op: "stop",
      paneId: "%1",
      agent: "claude",
      sessionId: "s1",
      accepted: [],
      closes: true,
      ...request,
    },
    panes.map(snapshot),
    PROCS,
    NOW,
  );
const reasonOf = (panes: PaneSpec[], request: Partial<EndRequest> = {}) => {
  const p = plan(panes, request);
  return p.kind === "act" ? lossTexts(p.losses).join(", ") || null : p.kind;
};
const FREE = { op: "close", agent: "", sessionId: "" } as const;

test("agentPid: the outermost foreground process of that name", () => {
  assertEquals(agentPid(100, "claude", PROCS), 101);
  assertEquals(agentPid(500, "codex", PROCS), 501);
  assertEquals(agentPid(200, "claude", PROCS), null);
});

test("planEnd: an agent asks unless nothing of its is under way", () => {
  const cases: [Partial<PaneSpec>, string | null][] = [
    [{ status: "idle" }, null],
    [{ status: "waiting", waitReason: "idle prompt" }, null],
    [{ status: "error", waitReason: "api error" }, null],
    [{ status: "running" }, "running"],
    [{ status: "running", background: "shell 1" }, "running"],
    // A wait whose deadline has passed shows as the idle prompt.
    [{
      status: "running",
      background: "cron 1",
      backgroundUntil: String(NOW - 1),
    }, null],
    [{ status: "waiting", waitReason: "permission" }, "waiting for permission"],
    [{ status: "waiting", waitReason: "question" }, "waiting for question"],
    [{ status: "waiting" }, "waiting for an answer"],
    [{ status: "" }, "state unknown"],
  ];
  for (const [state, want] of cases) {
    for (const op of ["stop", "close"] as const) {
      assertEquals(
        reasonOf([{ ...CLAUDE, ...state }, SHELL], { op }),
        want,
        `${op} ${JSON.stringify(state)}`,
      );
    }
  }
});

test("planEnd: X names the other panes of the window, x leaves them out", () => {
  const panes = [CLAUDE, { ...SHELL, window: "@1", command: "nvim" }, SHELL];
  assertEquals(reasonOf(panes), null);
  assertEquals(reasonOf(panes, { op: "close" }), "also open: nvim");
});

test("planEnd: X stops every agent of the window, x only its own", () => {
  const codex: PaneSpec = {
    pane: "%5",
    window: "@1",
    command: ".codex-wrapped",
    pid: 500,
    agent: "codex",
    status: "idle",
    sessionId: "s5",
  };
  const agents = (op: EndRequest["op"]) => {
    const p = plan([CLAUDE, codex, SHELL], { op });
    return p.kind === "act" ? p.agents : [];
  };
  assertEquals(agents("stop"), [
    { paneId: "%1", agent: "claude", pid: 101, busy: false, endsPane: false },
  ]);
  assertEquals(agents("close"), [
    { paneId: "%1", agent: "claude", pid: 101, busy: false, endsPane: false },
    { paneId: "%5", agent: "codex", pid: 501, busy: false, endsPane: false },
  ]);
});

test("planEnd: a free window asks only when something runs in it", () => {
  const at = (pid: number, command = "zsh") =>
    reasonOf(
      [{ pane: "%3", window: "@3", pid, command }, SHELL],
      { ...FREE, paneId: "%3" },
    );
  assertEquals(at(200), null);
  assertEquals(at(300, "just"), "just is running");
  // The foreground is the shell; the job was left with `&`.
  assertEquals(at(400), "tail is running");
});

test("planEnd: a free window is left alone once an agent runs in it", () => {
  assertEquals(plan([CLAUDE, SHELL], FREE), { kind: "gone" });
});

test("planEnd: a pane that changed hands is left alone", () => {
  assertEquals(plan([SHELL]), { kind: "gone" });
  assertEquals(plan([{ ...CLAUDE, sessionId: "s2" }]), { kind: "gone" });
  assertEquals(plan([{ ...CLAUDE, command: "zsh" }]), { kind: "gone" });
});

test("planEnd: a session's last window stays, its agent still stops", () => {
  const p = plan([CLAUDE], { op: "close" });
  assertEquals(p.kind === "act" && !p.closes && p.agents.length, 1);
  assertEquals(plan([SHELL], { ...FREE, paneId: "%2" }), { kind: "kept" });
  // Linked into a second session that holds nothing else.
  assertEquals(
    plan([SHELL, CLAUDE, { ...SHELL, session: "other" }], {
      ...FREE,
      paneId: "%2",
    }),
    { kind: "kept" },
  );
});

test("planEnd: X finds a job of a shell inside the pane's shell", () => {
  const nested = { ...CLAUDE, pid: 600 };
  assertEquals(reasonOf([nested, SHELL], { op: "close" }), "sleep is running");
  assertEquals(reasonOf([nested, SHELL]), null);
});

test("planEnd: an agent sharing its pane's process group ends the pane", () => {
  const endsPane = (pid: number) => {
    const p = plan([{ ...CLAUDE, pid }]);
    return p.kind === "act" && p.agents.map((a) => a.endsPane);
  };
  assertEquals(endsPane(700), [true]);
  // `sh -c 'claude; …'`
  assertEquals(endsPane(900), [true]);
  assertEquals(endsPane(100), [false]);
  assertEquals(endsPane(600), [false]);
});

test("planEnd: jobs behind a wrapper and in another agent's pane are named", () => {
  const wrapped = { ...CLAUDE, pid: 950 };
  assertEquals(reasonOf([wrapped, SHELL], { op: "close" }), "tail is running");
  const beside = {
    ...CLAUDE,
    pane: "%6",
    pid: 600,
    sessionId: "s6",
  };
  assertEquals(
    reasonOf([CLAUDE, beside, SHELL], { op: "close" }),
    "also open: claude, sleep",
  );
});

test("planEnd: a claude that runs as node is asked about", () => {
  const node = { ...CLAUDE, pid: 800, command: "node" };
  assertEquals(reasonOf([node, SHELL]), "node is running");
});

test("planEnd: an unregistered Codex is read from its title", () => {
  const id = "01a29e29-f1cb-7761-a5fa-54bc8cd3e5bf";
  const codex = (title: string) =>
    reasonOf(
      [
        {
          pane: "%5",
          window: "@5",
          command: ".codex-wrapped",
          pid: 500,
          title,
        },
        SHELL,
      ],
      { paneId: "%5", agent: "codex", sessionId: "" },
    );
  assertEquals(codex(`codex | ${id}`), null);
  assertEquals(codex(`codex | ${id} ⠋ | task`), "running");
  assertEquals(
    codex(`[ ! ] Action Required | codex | ${id} | task`),
    "waiting for an answer",
  );
});

test("planEnd: what y accepted does not cover what came after the question", () => {
  const keys = (panes: PaneSpec[]) => {
    const p = plan(panes, { op: "close" });
    return p.kind === "act" ? p.losses.map((l) => l.key) : [];
  };
  const busy = { ...CLAUDE, status: "running" };
  const split = { ...SHELL, window: "@1" };
  assertEquals(keys([busy, { ...SHELL, window: "@9" }]), ["agent"]);
  // The state may change under the question; a new pane is another loss.
  assertEquals(
    keys([{ ...CLAUDE, status: "waiting", waitReason: "permission" }, {
      ...SHELL,
      window: "@9",
    }]),
    ["agent"],
  );
  assertEquals(keys([busy, split, { ...SHELL, pane: "%9", window: "@9" }]), [
    "agent",
    "pane %2",
  ]);
});

test("planEnd: a question that named only the agent does not close the window", () => {
  const p = plan([CLAUDE, SHELL], { op: "close", closes: false });
  assertEquals(p.kind === "act" && p.closes, false);
});
