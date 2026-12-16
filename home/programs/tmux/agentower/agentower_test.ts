import { test } from "bun:test";
import { assertEquals, assertStringIncludes } from "@std/assert";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  agentowerMode,
  bodyHeightFor,
  CARD_ROWS,
  cardIndexAt,
  clampPreview,
  clampStep,
  clientPaneOf,
  enterTarget,
  inListArea,
  isKeyBurst,
  isLivePaneCommand,
  labelWithPending,
  listGeometry,
  matchesWaitFilter,
  mergePendingLabels,
  MOUSE_LEFT,
  MOUSE_RIGHT,
  MOUSE_WHEEL_DOWN,
  MOUSE_WHEEL_UP,
  nextCycleIndex,
  nextUserLabel,
  nextWaitingIndex,
  type PaneRow,
  parseMouse,
  parsePrefixKey,
  parsePreviewOption,
  parseRow,
  type PendingLabel,
  readAllAgentUsage,
  readTaskProgress,
  readTaskProgressForRow,
  showUsageCard,
  splitLayout,
  TMUX_FORMAT,
  USER_LABEL_CYCLE,
  visibleWindow,
  wrapStep,
} from "./agentower.tsx";
import {
  clampUsageTokens,
  DOGRUN,
  emptyMessage,
  ENTER_ICON,
  type HintState,
  hintTokens,
  previewFooterTokens,
  prMark,
  type Row2Seg,
  truncateTopSegBody,
  usageLayout,
  usageRows,
  usageRowWidth,
  usageStackedCardRows,
  usageStackedRows,
  type UsageToken,
} from "./components.tsx";
import type { AgentUsage } from "../shared/agent-usage.ts";
import { stringCells } from "./cell_width.ts";
import {
  expireBackground,
  type FreeWindow,
  isStartupCodex,
  PANE_SNAPSHOT_FORMAT,
  type PaneSnapshot,
  parsePaneSnapshot,
  selectFreeWindows,
  selectPaneRows,
  STATUS_META,
} from "./pane_row.ts";
import type { PrInfo, RowPr } from "./pr_status.ts";
import { parseProcesses } from "../shared/agent-presence.ts";

const STARTUP_ID = "11111111-1111-4111-8111-111111111111";
function startupSnapshot(overrides: Partial<PaneRow> = {}): PaneSnapshot {
  const fields = Array(25).fill("");
  fields[0] = "%10";
  fields[1] = "test:0.0";
  fields[2] = "codex";
  fields[3] = "/tmp/project";
  const row = { ...parseRow(fields.join("\x1f"))!, ...overrides };
  return {
    row,
    panePid: 100,
    windowId: "@0",
    sessionName: "test",
    windowIndex: "0",
    active: true,
    windowActivitySec: null,
    title: `codex | ${STARTUP_ID.slice(0, 29)}... | project`,
  };
}

test("startup snapshot preserves the existing row format and adds title and pid", () => {
  const fields = Array(25).fill("");
  fields[0] = "%10";
  const snapshot = parsePaneSnapshot(
    [
      ...fields,
      "100",
      "0",
      "/start",
      "@3",
      "wt:a",
      "2",
      "1",
      "1700000000",
      `codex | ${STARTUP_ID}`,
    ].join("\x1f"),
  );
  assertEquals(snapshot?.panePid, 100);
  assertEquals(snapshot?.title, `codex | ${STARTUP_ID}`);
  assertEquals(snapshot?.windowId, "@3");
  assertEquals(snapshot?.sessionName, "wt:a");
  assertEquals(snapshot?.windowIndex, "2");
  assertEquals(snapshot?.active, true);
  assertEquals(snapshot?.windowActivitySec, 1700000000);
  assertEquals(parsePaneSnapshot(fields.join("\x1f")), null);
  assertEquals(
    parsePaneSnapshot([...fields, "100", `codex | ${STARTUP_ID}`].join("\x1f")),
    null,
  );
});

test("parsePaneSnapshot: session name is stripped and a blank activity is null", () => {
  const fields = Array(25).fill("");
  fields[0] = "%10";
  const snapshot = parsePaneSnapshot(
    [...fields, "100", "0", "/s", "@3", "s\x1bname", "0", "0", "", "t"].join(
      "\x1f",
    ),
  );
  assertEquals(snapshot?.active, false);
  assertEquals(snapshot?.windowActivitySec, null);
  assertEquals(snapshot?.sessionName, "s name");
});

test("parsePaneSnapshot: a dead pane parses without a pid, a live one needs it", () => {
  const fields = Array(25).fill("");
  fields[0] = "%10";
  const line = (pid: string, dead: string) =>
    [...fields, pid, dead, "/start\x1bdir", "@3", "s", "0", "1", "", "t"]
      .join("\x1f");
  assertEquals(parsePaneSnapshot(line("", "1"))?.panePid, null);
  assertEquals(parsePaneSnapshot(line("", "0")), null);
  assertEquals(parsePaneSnapshot(line("0", "0")), null);
  assertEquals(parsePaneSnapshot(line("100", "0"))?.panePid, 100);
});

test("parsePaneSnapshot: a dead pane without a current path takes its start path", () => {
  const fields = Array(25).fill("");
  fields[0] = "%10";
  const line = (current: string, pid: string, dead: string) => {
    fields[3] = current;
    return [...fields, pid, dead, "/start\x1bdir", "@3", "s", "0", "1", "", "t"]
      .join("\x1f");
  };
  assertEquals(
    parsePaneSnapshot(line("", "", "1"))?.row.currentPath,
    "/start dir",
  );
  assertEquals(
    parsePaneSnapshot(line("/cur", "", "1"))?.row.currentPath,
    "/cur",
  );
  assertEquals(parsePaneSnapshot(line("", "100", "0"))?.row.currentPath, "");
});

function freeSnapshot(
  opts: {
    paneId: string;
    window: string;
    session?: string;
    active?: boolean;
    activity?: number | null;
    row?: Partial<PaneRow>;
    exited?: boolean;
  },
): PaneSnapshot {
  const session = opts.session ?? "s";
  const fields = Array(25).fill("");
  fields[0] = opts.paneId;
  fields[1] = `${session}:${opts.window}.0`;
  fields[2] = "zsh";
  fields[3] = `/work/${opts.window}`;
  return {
    row: { ...parseRow(fields.join("\x1f"))!, ...opts.row },
    panePid: opts.exited ? null : 100,
    windowId: `@${session}-${opts.window}`,
    sessionName: session,
    windowIndex: opts.window,
    active: opts.active ?? true,
    windowActivitySec: opts.activity === undefined ? 100 : opts.activity,
    title: "",
  };
}

const LIVE_CLAUDE = { agent: "claude", currentCommand: "claude" };
const label = (w: FreeWindow) => `${w.sessionName}:${w.windowIndex}`;

test("selectFreeWindows: a window without a live agent pane is free, even beside one that has it", () => {
  const snapshots = [
    freeSnapshot({ paneId: "%1", window: "1", row: LIVE_CLAUDE }),
    freeSnapshot({ paneId: "%2", window: "1", active: false }),
    freeSnapshot({ paneId: "%3", window: "2" }),
    freeSnapshot({ paneId: "%4", window: "0", session: "other" }),
  ];
  const free = selectFreeWindows(
    snapshots,
    selectPaneRows(snapshots, parseProcesses("")),
    null,
  );
  assertEquals(
    free.map((w) => [label(w), w.row.paneId, w.inRepo]),
    [["other:0", "%4", false], ["s:2", "%3", false]],
  );
});

test("selectFreeWindows: the window Agentower runs in is not offered", () => {
  const snapshots = [
    freeSnapshot({ paneId: "%1", window: "1" }),
    freeSnapshot({ paneId: "%2", window: "2" }),
  ];
  assertEquals(
    selectFreeWindows(snapshots, [], "%2").map(label),
    ["s:1"],
  );
});

test("selectFreeWindows: a stale agent pane leaves the window free and drops its old values", () => {
  const snapshots = [
    freeSnapshot({
      paneId: "%1",
      window: "3",
      row: {
        agent: "claude",
        status: "running",
        cwd: "/old/place",
        prompt: "old prompt",
        worktreeBranch: "old-branch",
        sessionId: "abc",
        userLabel: "review",
        background: "",
        backgroundUntilSec: null,
      },
    }),
  ];
  const [free] = selectFreeWindows(
    snapshots,
    selectPaneRows(snapshots, parseProcesses("")),
    null,
  );
  assertEquals(label(free), "s:3");
  assertEquals(free.row.cwd, "/work/3");
  assertEquals(free.row.currentPath, "/work/3");
  assertEquals(free.row.currentCommand, "zsh");
  assertEquals(free.row.agent, "");
  assertEquals(free.row.status, "");
  assertEquals(free.row.prompt, "");
  assertEquals(free.row.worktreeBranch, "");
  assertEquals(free.row.sessionId, "");
  assertEquals(free.row.userLabel, "");
});

test("selectFreeWindows: the window's active pane represents it", () => {
  const snapshots = [
    freeSnapshot({ paneId: "%1", window: "1", active: false }),
    freeSnapshot({ paneId: "%2", window: "1", active: true }),
    freeSnapshot({ paneId: "%3", window: "1", active: false }),
    freeSnapshot({ paneId: "%4", window: "2", active: false }),
    freeSnapshot({ paneId: "%5", window: "2", active: false }),
  ];
  assertEquals(
    selectFreeWindows(snapshots, [], null).map((w) => [label(w), w.row.paneId]),
    [["s:1", "%2"], ["s:2", "%4"]],
  );
});

test("selectFreeWindows: the other panes' commands follow in pane order, without the blank ones", () => {
  const snapshots = [
    freeSnapshot({
      paneId: "%1",
      window: "1",
      active: false,
      row: { currentCommand: "node" },
    }),
    freeSnapshot({ paneId: "%2", window: "1", active: true }),
    freeSnapshot({
      paneId: "%3",
      window: "1",
      active: false,
      row: { currentCommand: "" },
    }),
    freeSnapshot({
      paneId: "%4",
      window: "1",
      active: false,
      row: { currentCommand: "tail" },
    }),
    freeSnapshot({ paneId: "%5", window: "2" }),
  ];
  assertEquals(
    selectFreeWindows(snapshots, [], null).map((
      w,
    ) => [label(w), w.row.currentCommand, w.otherCommands]),
    [["s:1", "zsh", ["node", "tail"]], ["s:2", "zsh", []]],
  );
});

test("selectFreeWindows: an exited agent pane kept by remain-on-exit leaves its window free", () => {
  const snapshots = [
    freeSnapshot({ paneId: "%1", window: "1", exited: true, row: LIVE_CLAUDE }),
    freeSnapshot({ paneId: "%2", window: "2", active: true }),
    freeSnapshot({
      paneId: "%3",
      window: "2",
      active: false,
      exited: true,
      row: { currentCommand: "true" },
    }),
  ];
  const agents = selectPaneRows(snapshots, parseProcesses(""));
  assertEquals(agents, []);
  assertEquals(
    selectFreeWindows(snapshots, agents, null).map((
      w,
    ) => [label(w), w.row.paneId, w.row.agent, w.otherCommands]),
    [["s:1", "%1", "", []], ["s:2", "%2", "", ["true"]]],
  );
});

test("isStartupCodex: a dead pane with a Codex command and title is not one", () => {
  assertEquals(isStartupCodex(startupSnapshot()), true);
  assertEquals(isStartupCodex({ ...startupSnapshot(), panePid: null }), false);
});

test("selectFreeWindows: longest untouched first, then by session and window number", () => {
  const snapshots = [
    freeSnapshot({ paneId: "%1", window: "1", activity: 300 }),
    freeSnapshot({ paneId: "%2", window: "10", activity: 100 }),
    freeSnapshot({ paneId: "%3", window: "2", activity: 100 }),
    freeSnapshot({ paneId: "%5", window: "3", session: "a", activity: 100 }),
    freeSnapshot({ paneId: "%4", window: "4", activity: null }),
  ];
  assertEquals(
    selectFreeWindows(snapshots, [], null).map((
      w,
    ) => [label(w), w.activitySec]),
    [["s:4", null], ["a:3", 100], ["s:2", 100], ["s:10", 100], ["s:1", 300]],
  );
});

test("unregistered Codex is idle with no previous session data", () => {
  const s = startupSnapshot({
    agent: "claude",
    status: "running",
    sessionId: "old",
    prompt: "old prompt",
    currentTool: "Bash",
    subagents: "old:child",
    startedAtSec: 10,
    lastActivityAtSec: 20,
    contextUsedPct: 90,
    userLabel: "review",
    background: "",
    backgroundUntilSec: null,
    cwd: "/tmp/old",
    worktreeBranch: "old",
  });
  assertEquals(isStartupCodex(s), true);
  const [row] = selectPaneRows([s], parseProcesses("100 1 zsh\n110 100 codex"));
  assertEquals([row.agent, row.status, row.startup], ["codex", "idle", true]);
  assertEquals([row.paneId, row.target, row.cwd], [
    "%10",
    "test:0.0",
    "/tmp/project",
  ]);
  assertEquals([
    row.sessionId,
    row.prompt,
    row.currentTool,
    row.subagents,
    row.userLabel,
    row.worktreeBranch,
  ], ["", "", "", "", "", ""]);
  assertEquals([row.startedAtSec, row.lastActivityAtSec, row.contextUsedPct], [
    null,
    null,
    null,
  ]);
});

test("registered current session supersedes startup without changing its pane identity", () => {
  const s = startupSnapshot({
    agent: "codex",
    status: "running",
    sessionId: STARTUP_ID,
    prompt: "current",
  });
  assertEquals(isStartupCodex(s), false);
  assertEquals(selectPaneRows([s], new Map()), [s.row]);
  const reused = {
    ...s,
    title: "codex | 22222222-2222-4222-8222-22222... | next",
  };
  const [row] = selectPaneRows([reused], parseProcesses("100 1 codex"));
  assertEquals([row.paneId, row.status, row.prompt], [
    s.row.paneId,
    "idle",
    "",
  ]);
});

test("startup discovery rejects shells, invalid titles, missing processes and embedded Codex", () => {
  const s = startupSnapshot();
  const top = parseProcesses("100 1 codex");
  assertEquals(selectPaneRows([{ ...s, title: "ordinary title" }], top), []);
  assertEquals(
    selectPaneRows([startupSnapshot({ currentCommand: "zsh" })], top),
    [],
  );
  assertEquals(selectPaneRows([s], new Map()), []);
  assertEquals(
    selectPaneRows(
      [s],
      parseProcesses("100 1 zsh\n105 100 claude\n110 105 codex"),
    ),
    [],
  );
});

test("startup rows never read old task progress from their directory", async () => {
  const [row] = selectPaneRows(
    [startupSnapshot()],
    parseProcesses("100 1 codex"),
  );
  assertEquals(await readTaskProgressForRow(row), null);
});

test("TMUX_FORMAT contains 25 US-separated field tokens", () => {
  const fields = TMUX_FORMAT.split("\x1f");
  assertEquals(fields.length, 25);
});

// A line break or US in a free-text value would split or shift the line, and
// the pane would leave the list; tmux has to blank them before printing.
test("every free-text field has tmux blank its control bytes", () => {
  const fields = PANE_SNAPSHOT_FORMAT.split("\x1f");
  assertEquals(fields.length, 34);
  const generated = new Set([0, 1, 25, 26, 28, 29, 30, 31, 32]);
  const blanked = /^#\{s\/\[\x01- \]\/ \/:[@a-z_]+\}$/;
  for (const [i, field] of fields.entries()) {
    assertEquals(blanked.test(field), !generated.has(i), field);
  }
  assertEquals(PANE_SNAPSHOT_FORMAT.includes("\n"), false);
});

test("parseRow: full row with all fields present", () => {
  const line = [
    "%42",
    "0:1.2",
    "node",
    "/Users/wadackel/dotfiles",
    "claude",
    "waiting",
    "1700000000",
    "/Users/wadackel/dotfiles",
    "main",
    "Explore:a1|Plan:b2",
    "hello world",
    "permission-denied",
    "Bash",
    "sess-abc",
    "Edit",
    "/x/y/file.ts",
    "1700001234",
    "pnpm test",
    "agentower.tsx",
    "Exit code 1",
    "42",
    "review",
    "sess-abc",
    "agent 1 · shell 1",
    "1700009999",
  ].join("\x1f");
  const row = parseRow(line);
  const expected: PaneRow = {
    paneId: "%42",
    target: "0:1.2",
    currentCommand: "node",
    currentPath: "/Users/wadackel/dotfiles",
    agent: "claude",
    status: "waiting",
    startedAtSec: 1700000000,
    cwd: "/Users/wadackel/dotfiles",
    worktreeBranch: "main",
    subagents: "Explore:a1|Plan:b2",
    prompt: "hello world",
    waitReason: "permission-denied",
    currentTool: "Bash",
    sessionId: "sess-abc",
    lastTool: "Edit",
    lastEditFile: "/x/y/file.ts",
    lastActivityAtSec: 1700001234,
    currentToolSubject: "pnpm test",
    lastToolSubject: "agentower.tsx",
    lastToolError: "Exit code 1",
    contextUsedPct: 42,
    userLabel: "review",
    background: "agent 1 · shell 1",
    backgroundUntilSec: 1700009999,
  };
  assertEquals(row, expected);
});

test("parseRow: empty @pane_* fields stay as empty strings / null", () => {
  const line = Array(25).fill("").map((v, i) =>
    i === 0 ? "%1" : (i === 3 ? "/home/me" : v)
  )
    .join("\x1f");
  const row = parseRow(line);
  assertEquals(row?.agent, "");
  assertEquals(row?.status, "");
  assertEquals(row?.startedAtSec, null);
  assertEquals(row?.subagents, "");
  assertEquals(row?.currentTool, "");
  assertEquals(row?.worktreeBranch, "");
  assertEquals(row?.currentPath, "/home/me");
  assertEquals(row?.sessionId, "");
  assertEquals(row?.lastTool, "");
  assertEquals(row?.lastEditFile, "");
  assertEquals(row?.lastActivityAtSec, null);
  assertEquals(row?.currentToolSubject, "");
  assertEquals(row?.lastToolSubject, "");
  assertEquals(row?.lastToolError, "");
  assertEquals(row?.contextUsedPct, null);
  assertEquals(row?.userLabel, "");
});

test("parseRow: unknown status normalized to empty string", () => {
  const line = Array(25).fill("").map((v, i) =>
    i === 0 ? "%1" : i === 1 ? "0:0.0" : i === 2 ? "zsh" : i === 5 ? "bogus" : v
  ).join("\x1f");
  assertEquals(parseRow(line)?.status, "");
});

test("parseRow: unknown userLabel normalized to empty string", () => {
  const line = Array(25).fill("").map((v, i) =>
    i === 0 ? "%1" : i === 21 ? "bogus" : v
  ).join("\x1f");
  assertEquals(parseRow(line)?.userLabel, "");
});

test("parseRow: valid userLabel preserved", () => {
  for (const label of ["review", "parked", "feedback", "pending"] as const) {
    const line = Array(25).fill("").map((v, i) =>
      i === 0 ? "%1" : i === 21 ? label : v
    ).join("\x1f");
    assertEquals(parseRow(line)?.userLabel, label);
  }
});

// --- userLabel session-binding gate ---
// parseRow honors @pane_user_label only when @pane_user_label_session (field
// 22) matches @pane_session_id (field 13). A new agent session writes a fresh
// session id, so a label bound to a closed session falls through to "".

function rowWithLabelSession(
  sessionId: string,
  userLabel: string,
  userLabelSession: string,
): string {
  return Array(25).fill("").map((v, i) =>
    i === 0
      ? "%1"
      : i === 13
      ? sessionId
      : i === 21
      ? userLabel
      : i === 22
      ? userLabelSession
      : v
  ).join("\x1f");
}

test("parseRow: userLabel kept when label session matches current session", () => {
  const line = rowWithLabelSession("sess-A", "review", "sess-A");
  assertEquals(parseRow(line)?.userLabel, "review");
});

test("parseRow: userLabel dropped when label session != current session", () => {
  // Stale label left over from a previous session on the same pane.
  const line = rowWithLabelSession("sess-NEW", "review", "sess-OLD");
  assertEquals(parseRow(line)?.userLabel, "");
});

test("parseRow: userLabel none when both session ids empty", () => {
  const line = rowWithLabelSession("", "", "");
  assertEquals(parseRow(line)?.userLabel, "");
});

test("parseRow: non-numeric started_at → null (safe parse)", () => {
  const line = Array(25).fill("").map((v, i) =>
    i === 0 ? "%1" : i === 1 ? "0:0.0" : i === 5 ? "idle" : i === 6 ? "nope" : v
  ).join("\x1f");
  assertEquals(parseRow(line)?.startedAtSec, null);
});

test("parseRow: non-numeric last_activity_at → null (safe parse)", () => {
  const line = Array(25).fill("").map((v, i) =>
    i === 0 ? "%1" : i === 16 ? "nope" : v
  ).join("\x1f");
  assertEquals(parseRow(line)?.lastActivityAtSec, null);
});

test("parseRow: non-numeric context_used_pct → null (safe parse)", () => {
  const line = Array(25).fill("").map((v, i) =>
    i === 0 ? "%1" : i === 20 ? "nope" : v
  ).join("\x1f");
  assertEquals(parseRow(line)?.contextUsedPct, null);
});

test("parseRow: valid context_used_pct parsed as integer", () => {
  const line = Array(25).fill("").map((v, i) =>
    i === 0 ? "%1" : i === 20 ? "75" : v
  ).join("\x1f");
  assertEquals(parseRow(line)?.contextUsedPct, 75);
});

test("nextUserLabel: cycles none → review → parked → feedback → pending → none", () => {
  assertEquals(nextUserLabel(""), "review");
  assertEquals(nextUserLabel("review"), "parked");
  assertEquals(nextUserLabel("parked"), "feedback");
  assertEquals(nextUserLabel("feedback"), "pending");
  assertEquals(nextUserLabel("pending"), "");
});

test("nextUserLabel: step -1 cycles none → pending → feedback → parked → review → none", () => {
  assertEquals(nextUserLabel("", -1), "pending");
  assertEquals(nextUserLabel("pending", -1), "feedback");
  assertEquals(nextUserLabel("feedback", -1), "parked");
  assertEquals(nextUserLabel("parked", -1), "review");
  assertEquals(nextUserLabel("review", -1), "");
});

test("parseRow: control bytes (ESC/BEL/NUL) in string fields are stripped to space", () => {
  // Adversarial input: attacker-controlled cwd / branch / prompt embed ESC, BEL,
  // NUL bytes. parseRow must replace each with a space so Ink rendering cannot
  // execute terminal escape sequences. `\x1b` `\x07` `\x00` differ from `\x1f`
  // (US, field separator), so the 23-field structure survives.
  const fields = [
    "%9", // 0 paneId
    "0:0.0", // 1 target
    "node", // 2 currentCommand
    "/tmp/\x1b]0;pwn\x07/dir", // 3 currentPath — ESC + BEL escape sequence
    "claude", // 4 agent
    "running", // 5 status
    "1700000000", // 6 startedAt
    "/repo/\x1b[2Jproject", // 7 cwd — ESC + screen-clear
    "feat\x07branch", // 8 worktreeBranch — BEL
    "Type:id\x00x", // 9 subagents — NUL
    "hi\x1b[Aworld\u009b31m\u009d0;t\x7fx", // 10 prompt — C1 CSI / OSC, DEL
    "stuck\x07", // 11 waitReason
    "Bash\x00", // 12 currentTool
    "sid-001", // 13 sessionId
    "Edit", // 14 lastTool
    "/path/to/\x1b[2Kfile.ts", // 15 lastEditFile
    "1700000010", // 16 lastActivityAt
    "subj\x1b[A", // 17 currentToolSubject
    "lasts\x07", // 18 lastToolSubject
    "err\x00msg", // 19 lastToolError
    "10", // 20 contextUsedPct
    "review", // 21 userLabel
    "sid-001", // 22 userLabelSession (matches sessionId → label honored)
    "shell\x1b[A 1", // 23 background
    "", // 24 backgroundUntil
  ];
  const row = parseRow(fields.join("\x1f"));
  // All ESC / BEL / NUL / DEL bytes and C1 controls replaced with " ".
  assertEquals(row?.currentPath, "/tmp/ ]0;pwn /dir");
  assertEquals(row?.background, "shell [A 1");
  assertEquals(row?.cwd, "/repo/ [2Jproject");
  assertEquals(row?.worktreeBranch, "feat branch");
  assertEquals(row?.subagents, "Type:id x");
  assertEquals(row?.prompt, "hi [Aworld 31m 0;t x");
  assertEquals(row?.waitReason, "stuck ");
  assertEquals(row?.currentTool, "Bash ");
  assertEquals(row?.lastEditFile, "/path/to/ [2Kfile.ts");
  assertEquals(row?.currentToolSubject, "subj [A");
  assertEquals(row?.lastToolSubject, "lasts ");
  assertEquals(row?.lastToolError, "err msg");
});

test("parseRow: malformed input returns null", () => {
  assertEquals(parseRow(""), null);
  assertEquals(parseRow("only\x1ftwo"), null);
  // 22 fields (one short of 23) → null
  const twentyTwo = Array(22).fill("x").join("\x1f");
  assertEquals(parseRow(twentyTwo), null);
  // 23 fields but paneId empty → null (matches bash SELF_PANE_ID skip logic)
  const emptyId = Array(25).fill("").join("\x1f");
  assertEquals(parseRow(emptyId), null);
  // 26 fields: a value carrying a US would shift every field after it
  assertEquals(parseRow(["%1", ...Array(25).fill("x")].join("\x1f")), null);
});

test("isLivePaneCommand: accepts live claude entry points", () => {
  assertEquals(isLivePaneCommand("claude", ".claude-wrapped"), true);
  assertEquals(isLivePaneCommand("claude", "claude"), true);
  assertEquals(isLivePaneCommand("claude", "node"), true);
});

test("isLivePaneCommand: accepts live opencode entry points", () => {
  assertEquals(isLivePaneCommand("opencode", ".opencode-wrapp"), true);
  assertEquals(isLivePaneCommand("opencode", ".opencode-wrapped"), true);
  assertEquals(isLivePaneCommand("opencode", "opencode"), true);
});

test("isLivePaneCommand: accepts live codex entry points", () => {
  assertEquals(isLivePaneCommand("codex", ".codex-wrapped"), true);
  assertEquals(isLivePaneCommand("codex", "codex"), true);
});

test("isLivePaneCommand: accepts the agy binary only", () => {
  assertEquals(isLivePaneCommand("agy", "agy"), true);
  assertEquals(isLivePaneCommand("agy", "zsh"), false);
  assertEquals(isLivePaneCommand("claude", "agy"), false);
  assertEquals(isLivePaneCommand("agy", ".claude-wrapped"), false);
});

test("isLivePaneCommand: cross-agent rejection", () => {
  // claude pane running opencode binary or vice versa is not a live session
  assertEquals(isLivePaneCommand("claude", ".opencode-wrapp"), false);
  assertEquals(isLivePaneCommand("opencode", ".claude-wrapped"), false);
  assertEquals(isLivePaneCommand("claude", ".codex-wrapped"), false);
  assertEquals(isLivePaneCommand("codex", ".claude-wrapped"), false);
});

test("isLivePaneCommand: rejects non-AI commands", () => {
  assertEquals(isLivePaneCommand("claude", "zsh"), false);
  assertEquals(isLivePaneCommand("claude", "bash"), false);
  assertEquals(isLivePaneCommand("opencode", "zsh"), false);
  assertEquals(isLivePaneCommand("codex", "zsh"), false);
  assertEquals(isLivePaneCommand("claude", ""), false);
});

test("isLivePaneCommand: rejects unknown agent", () => {
  assertEquals(isLivePaneCommand("shell", ".claude-wrapped"), false);
  assertEquals(isLivePaneCommand("", ".claude-wrapped"), false);
  assertEquals(isLivePaneCommand("opencode_v2", ".opencode-wrapp"), false);
});

// --- readTaskProgress ---

async function withFixtureHome<T>(
  fn: (homeDir: string) => Promise<T>,
): Promise<T> {
  const fixtureHome = join(
    import.meta.dirname,
    "fixtures/task-progress-home",
  );
  const originalHome = process.env.HOME;
  process.env.HOME = fixtureHome;
  try {
    return await fn(fixtureHome);
  } finally {
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
  }
}

async function withTempHome<T>(
  fn: (homeDir: string) => Promise<T>,
): Promise<T> {
  const home = await mkdtemp("/tmp/agentower-codex-home-");
  const originalHome = process.env.HOME;
  process.env.HOME = home;
  try {
    return await fn(home);
  } finally {
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
    await rm(home, { recursive: true }).catch(() => undefined);
  }
}

// --- readAllAgentUsage ---

test("readAllAgentUsage: drops agents whose every window reset, labels agy groups", async () => {
  await withTempHome(async (home) => {
    const now = 1_800_000_000;
    const dir = `${home}/.local/state/agent-usage`;
    await mkdir(dir, { recursive: true });
    const put = (agent: string, resets: number[]) =>
      writeFile(
        `${dir}/${agent}.json`,
        JSON.stringify({
          agent,
          updatedAt: now - 60,
          windows: resets.map((resetsAt, i) => ({
            label: i === 0 ? "5h" : "7d",
            usedPct: 20,
            resetsAt,
          })),
        }),
      );
    await put("claude", [now - 10, now + 3600]);
    await put("codex", [now - 10, now - 5]);
    await put("agy-gemini", [now + 600, now + 86400]);
    await put("agy-claude", [0, 0]);
    const usages = await readAllAgentUsage(now);
    assertEquals(usages.map((u) => u.agent), ["claude", "agy gemini"]);
  });
});

function codexRow(cwd: string): PaneRow {
  return {
    paneId: "%1",
    target: "test:0.0",
    currentCommand: "codex",
    currentPath: cwd,
    agent: "codex",
    status: "running",
    startedAtSec: null,
    cwd,
    worktreeBranch: "",
    subagents: "",
    prompt: "",
    waitReason: "",
    currentTool: "",
    sessionId: "codex-session",
    lastTool: "",
    lastEditFile: "",
    lastActivityAtSec: null,
    currentToolSubject: "",
    lastToolSubject: "",
    lastToolError: "",
    contextUsedPct: null,
    userLabel: "",
    background: "",
    backgroundUntilSec: null,
  };
}

test("readTaskProgress: empty sessionId → null", async () => {
  assertEquals(await readTaskProgress(""), null);
});

test("readTaskProgress: sessionId with path-traversal chars → null", async () => {
  assertEquals(await readTaskProgress("../etc"), null);
  assertEquals(await readTaskProgress("./."), null);
  assertEquals(await readTaskProgress("foo/bar"), null);
  assertEquals(await readTaskProgress(".."), null);
});

test("readTaskProgress: missing dir → null", async () => {
  await withFixtureHome(async () => {
    const result = await readTaskProgress("nonexistent-session");
    assertEquals(result, null);
  });
});

test("readTaskProgress: aggregates completed/total counts", async () => {
  await withFixtureHome(async () => {
    const sessionId = "sess-A";
    const result = await readTaskProgress(sessionId);
    assertEquals(result, { done: 2, total: 3 });
  });
});

test("readTaskProgress: empty dir → null", async () => {
  await withFixtureHome(async () => {
    const sessionId = "sess-empty";
    const result = await readTaskProgress(sessionId);
    assertEquals(result, null);
  });
});

test("readTaskProgress: skips malformed json", async () => {
  await withFixtureHome(async () => {
    const sessionId = "sess-broken";
    const result = await readTaskProgress(sessionId);
    assertEquals(result, { done: 1, total: 1 });
  });
});

test("readTaskProgress: non-json files ignored", async () => {
  await withFixtureHome(async () => {
    const sessionId = "sess-mixed";
    const result = await readTaskProgress(sessionId);
    assertEquals(result, { done: 0, total: 1 });
  });
});

test("readTaskProgressForRow: a codex row shows no progress, even beside an old plan record", async () => {
  await withTempHome(async (home) => {
    const cwd = `${home}/work/project`;
    const plansDir = `${home}/.codex/plans`;
    await mkdir(cwd, { recursive: true });
    await mkdir(plansDir, { recursive: true });
    const planPath = `${plansDir}/sample-plan.md`;
    await writeFile(planPath, "## sample plan\n");
    await writeFile(
      // The suffix older $plan runs gave the record; joined so a search for
      // the retired name finds no live use of it.
      `${plansDir}/sample-plan.${["evidence", "json"].join(".")}`,
      JSON.stringify({
        plan: "sample-plan.md",
        tasks: [{ id: "task-1", status: "completed" }],
      }),
    );
    assertEquals(await readTaskProgressForRow(codexRow(cwd)), null);
  });
});

// --- truncateTopSegBody ---

function mkSeg(overrides: Partial<Row2Seg> = {}): Row2Seg {
  return {
    key: "tool",
    icon: "󰒓",
    body: "",
    color: "cyan",
    ...overrides,
  };
}

test("truncateTopSegBody: tool seg with `)` terminator → appends `…)` preserving paren", () => {
  // budget 15 → maxBodyCells 13 → keep first 11 cps + "…)"
  const seg = mkSeg({ body: "Bash(pnpm test here ok)" });
  assertEquals(truncateTopSegBody(seg, 15), "Bash(pnpm t…)");
});

test("truncateTopSegBody: bare tool name (no paren) → generic slice", () => {
  // No `)` terminator → fall through to raw code-point slice, no ellipsis.
  // budget 12 → maxBodyCells 10 → first 10 cps.
  const seg = mkSeg({ body: "BashToolXYZWriteTailChunk" });
  assertEquals(truncateTopSegBody(seg, 12), "BashToolXY");
});

test("truncateTopSegBody: tool seg with error suffix → generic slice", () => {
  // Body ends with error text, not `)`, so paren-preservation does not fire.
  // budget 16 → maxBodyCells 14 → cut inside the error tail, no ellipsis.
  const seg = mkSeg({ body: "Bash(test) \u{F0156} Exit code 1" });
  assertEquals(truncateTopSegBody(seg, 16), "Bash(test) \u{F0156} E");
});

test("truncateTopSegBody: CJK body is cut by display cells", () => {
  // budget 12 → maxBodyCells 10; each kana is 2 cells.
  const seg = mkSeg({ key: "file", body: "設計ドキュメント.md" });
  const out = truncateTopSegBody(seg, 12);
  assertEquals(out, "設計ドキュ");
  assertEquals(stringCells(out) <= 10, true);
});

test("truncateTopSegBody: CJK tool subject keeps its paren within the cell budget", () => {
  const seg = mkSeg({ body: "Edit(設計ドキュメント.md)" });
  const out = truncateTopSegBody(seg, 16);
  assertEquals(out, "Edit(設計ド…)");
  assertEquals(stringCells(out) <= 14, true);
});

test("truncateTopSegBody: budget with slack → body returned unchanged", () => {
  // maxBodyCells >= cps.length → slice returns full body.
  const seg = mkSeg({ body: "Bash(ok)" });
  assertEquals(truncateTopSegBody(seg, 100), "Bash(ok)");
});

test("default.nix builds the binary without bunfig.toml and .env autoload", async () => {
  // The popup's working directory is the pane's, so any repository's. A
  // compiled Bun binary runs the preload named in a bunfig.toml there and
  // loads its .env unless both autoloads are turned off at build time.
  const text = await readFile(
    new URL("../default.nix", import.meta.url),
    "utf8",
  );
  const m = text.match(/build --compile[\s\S]*?--outfile/);
  if (!m) {
    throw new Error("Could not locate the bun build invocation in default.nix");
  }
  for (
    const flag of [
      "--no-compile-autoload-bunfig",
      "--no-compile-autoload-dotenv",
    ]
  ) {
    if (!m[0].includes(flag)) {
      throw new Error(`Missing ${flag} in the bun build invocation`);
    }
  }
});

test("truncateTopSegBody: budget too small for `…)` → generic slice fallback", () => {
  // maxBodyCells < 3 → paren-preservation guard fails, fall back to slice.
  const seg = mkSeg({ body: "Bash(x)" });
  assertEquals(truncateTopSegBody(seg, 4), "Ba");
});

// --- Usage card ---

const USAGE_NOW = 1786248126;

function mkUsage(
  agent: string,
  overrides: Partial<AgentUsage> = {},
): AgentUsage {
  return {
    agent,
    updatedAt: USAGE_NOW,
    windows: [
      { label: "5h", usedPct: 42, resetsAt: USAGE_NOW + 6420 },
      { label: "7d", usedPct: 13, resetsAt: USAGE_NOW + 500000 },
    ],
    ...overrides,
  };
}

// Codex's current upstream shape: one 7d window, no 5h.
function mkCodex7d(overrides: Partial<AgentUsage> = {}): AgentUsage {
  return mkUsage("codex", {
    windows: [{ label: "7d", usedPct: 17, resetsAt: USAGE_NOW + 500000 }],
    ...overrides,
  });
}

// Wide enough that every layout keeps its bars.
const WIDE = 200;

// Same literal the e2e assertions use; components.tsx keeps its own copy
// private.
const COUNTDOWN_ICON = "\u{F0450}";

function rowText(row: UsageToken[]): string {
  return row.map((t) => t.text).join("");
}

function colStart(row: UsageToken[], label: string): number {
  const text = rowText(row);
  const at = text.indexOf(label);
  // split()[0] on a missing label returns the whole row, so two rows that never
  // carry the label would compare equal and the alignment assertion would pass
  // without observing anything.
  if (at < 0) throw new Error(`no ${label} column in row: ${text}`);
  return stringCells(text.slice(0, at));
}

test("showUsageCard: hidden without data regardless of size", () => {
  assertEquals(showUsageCard([], 74, 48), false);
  assertEquals(showUsageCard([mkUsage("claude")], 74, 48), true);
});

test("showUsageCard: needs an inner width that fits a bar-less row", () => {
  const usages = [mkUsage("claude"), mkCodex7d()];
  // Preview 46 leaves 42 inside the card, the bar-less row width.
  assertEquals(showUsageCard(usages, 45, 48), false);
  assertEquals(showUsageCard(usages, 46, 48), true);
});

test("showUsageCard: the preview keeps 8 rows under the card", () => {
  assertEquals(showUsageCard([mkUsage("claude")], 74, 10), false);
  assertEquals(showUsageCard([mkUsage("claude")], 74, 11), true);
  assertEquals(showUsageCard([mkUsage("claude"), mkCodex7d()], 74, 11), false);
  assertEquals(showUsageCard([mkUsage("claude"), mkCodex7d()], 74, 12), true);
});

test("bodyHeightFor: a top blank row plus the key-hint bar and its margin take three rows", () => {
  assertEquals(bodyHeightFor(50), 47);
});

test("bodyHeightFor: a short terminal gets a short body, never one past the frame", () => {
  assertEquals(bodyHeightFor(6), 3);
  assertEquals(bodyHeightFor(3), 0);
  assertEquals(bodyHeightFor(1), 0);
});

test("splitLayout: columns plus gutter never exceed the terminal", () => {
  for (
    const cols of [13, 20, 30, 41, 60, 61, 67, 80, 113, 129, 130, 150, 200]
  ) {
    const { stacked, listWidth, previewWidth } = splitLayout(cols);
    const used = stacked
      ? Math.max(listWidth, previewWidth)
      : listWidth + 2 + previewWidth;
    assertEquals(
      used <= cols,
      true,
      `cols=${cols} used=${used} (list=${listWidth} preview=${previewWidth})`,
    );
  }
});

test("splitLayout: below 130 columns the list and the preview stack at full width", () => {
  assertEquals(splitLayout(129), {
    stacked: true,
    listWidth: 129,
    previewWidth: 129,
  });
  assertEquals(splitLayout(130), {
    stacked: false,
    listWidth: 78,
    previewWidth: 50,
  });
});

test("splitLayout: cols 150 gives the list the full 90-cell row-1 budget", () => {
  assertEquals(splitLayout(150), {
    stacked: false,
    listWidth: 90,
    previewWidth: 58,
  });
});

// --- Sidebar mode ---

test("agentowerMode: --sidebar wins over --dashboard, neither is the popup", () => {
  assertEquals(agentowerMode([]), "popup");
  assertEquals(agentowerMode(["--dashboard"]), "dashboard");
  assertEquals(agentowerMode(["--sidebar"]), "sidebar");
  assertEquals(agentowerMode(["--dashboard", "--sidebar"]), "sidebar");
});

// 48 × 60 is the WezTerm sidebar; 7 rows is a stacked Usage card for claude
// (5h, 7d) and codex (7d).
const sidebarAt = (
  overrides: Partial<Parameters<typeof listGeometry>[0]> = {},
) =>
  listGeometry({
    columns: 48,
    rows: 60,
    total: 8,
    selected: 0,
    prevOffset: 0,
    usageRows: 7,
    previewOverride: null,
    sidebar: true,
    ...overrides,
  });

test("listGeometry sidebar: preview hidden by default, the list runs down to the Usage card", () => {
  const g = sidebarAt();
  assertEquals(g.previewShown, false);
  assertEquals(g.listWidth, 48);
  // 57 rows under the top row and above the hint bar, less the gutter and Usage.
  assertEquals(g.bodyHeight, 57 - 1 - 7);
  assertEquals(g.previewRows, 7);
});

test("listGeometry sidebar: p opens the preview and caps the list at 65 %", () => {
  const g = sidebarAt({ total: 20, previewOverride: true });
  assertEquals(g.previewShown, true);
  // 65 % of 57 is 37 rows: 8 cards and the two scroll indicators take 34.
  assertEquals(g.bodyHeight, 34);
  assertEquals(g.previewRows, 57 - g.bodyHeight - 1);
});

test("listGeometry: the same 48 × 60 outside the sidebar opens the preview", () => {
  const g = sidebarAt({ sidebar: false, usageRows: 4 });
  assertEquals(g.previewShown, true);
});

test("listGeometry: a short stacked list keeps the rows of a scrolling one", () => {
  const g = listGeometry({
    columns: 121,
    rows: 40,
    total: 2,
    selected: 0,
    prevOffset: 0,
  });
  assertEquals(
    { stacked: g.stacked, body: g.bodyHeight, preview: g.previewRows },
    { stacked: true, body: 14, preview: 22 },
  );
  assertEquals(g.view.scrolling, false);
});

test("listGeometry: a stacked preview never grows past a long list's", () => {
  for (const rows of [40, 45]) {
    const at = (total: number) =>
      listGeometry({ columns: 121, rows, total, selected: 0, prevOffset: 0 })
        .previewRows;
    const long = at(10);
    for (let total = 1; total <= 10; total++) {
      assertEquals(at(total) <= long, true, `rows ${rows} total ${total}`);
    }
    assertEquals(at(1), long, `rows ${rows}`);
  }
});

test("listGeometry sidebar: a short list opened with p still shrinks to its cards", () => {
  const g = sidebarAt({ total: 1, previewOverride: true });
  assertEquals(g.bodyHeight, CARD_ROWS);
  assertEquals(g.previewRows, 57 - CARD_ROWS - 1);
});

test("listGeometry: a long stacked list scrolls within 40 % of the rows", () => {
  const g = listGeometry({
    columns: 121,
    rows: 40,
    total: 10,
    selected: 0,
    prevOffset: 0,
  });
  assertEquals({ body: g.bodyHeight, preview: g.previewRows }, {
    body: 14,
    preview: 22,
  });
  assertEquals({ count: g.view.count, below: g.view.below }, {
    count: 3,
    below: 7,
  });
});

test("listGeometry: a short stacked popup shown with p keeps a scrolling list's rows", () => {
  const at = (total: number) => {
    const g = listGeometry({
      columns: 120,
      rows: 20,
      total,
      selected: 0,
      prevOffset: 0,
      previewOverride: true,
    });
    return { body: g.bodyHeight, preview: g.previewRows };
  };
  assertEquals(at(1), { body: 6, preview: 10 });
  assertEquals(at(10), { body: 6, preview: 10 });
});

test("listGeometry: the preview's 8 rows cap the sidebar list before its 65 %", () => {
  // 22 rows: 65 % would give the list 14 and 3 cards, the floor caps it at 13.
  const g = sidebarAt({ rows: 25, total: 10, previewOverride: true });
  assertEquals({ body: g.bodyHeight, preview: g.previewRows }, {
    body: 10,
    preview: 11,
  });
});

test("listGeometry: a scrolling stacked list gives its spare rows to the preview", () => {
  // avail 42 caps the list at 16 rows; three full cards and the indicators use 14.
  const g = listGeometry({
    columns: 121,
    rows: 45,
    total: 10,
    selected: 0,
    prevOffset: 0,
  });
  assertEquals({ body: g.bodyHeight, preview: g.previewRows }, {
    body: 14,
    preview: 27,
  });
});

test("listGeometry: too few rows for the preview leave the stacked list alone", () => {
  const g = listGeometry({
    columns: 120,
    rows: 12,
    total: 10,
    selected: 0,
    prevOffset: 0,
    previewOverride: true,
  });
  assertEquals({ body: g.bodyHeight, preview: g.previewRows }, {
    body: bodyHeightFor(12),
    preview: 0,
  });
  assertEquals(g.previewShown, false);
});

test("listGeometry: a stacked list too narrow for a preview takes every row", () => {
  const g = listGeometry({
    columns: 13,
    rows: 40,
    total: 2,
    selected: 0,
    prevOffset: 0,
  });
  assertEquals({ body: g.bodyHeight, preview: g.previewRows }, {
    body: bodyHeightFor(40),
    preview: 0,
  });
});

test("listGeometry: an empty stacked list leaves rows for the usage card only", () => {
  const at = (usageRows: number) => {
    const g = listGeometry({
      columns: 121,
      rows: 40,
      total: 0,
      selected: 0,
      prevOffset: 0,
      usageRows,
    });
    return { body: g.bodyHeight, preview: g.previewRows };
  };
  assertEquals(at(0), { body: bodyHeightFor(40), preview: 0 });
  assertEquals(at(3), { body: 33, preview: 3 });
});

test("listGeometry: a stacked popup under 32 rows hides the preview", () => {
  const at = (rows: number, usageRows = 0) => {
    const g = listGeometry({
      columns: 121,
      rows,
      total: 10,
      selected: 0,
      prevOffset: 0,
      usageRows,
    });
    return {
      shown: g.previewShown,
      body: g.bodyHeight,
      preview: g.previewRows,
      count: g.view.count,
    };
  };
  assertEquals(at(31), {
    shown: false,
    body: bodyHeightFor(31),
    preview: 0,
    count: 6,
  });
  assertEquals(at(20), { shown: false, body: 17, preview: 0, count: 3 });
  // The Usage card stays under the list.
  assertEquals(at(20, 3), { shown: false, body: 13, preview: 3, count: 2 });
  assertEquals(at(32), { shown: true, body: 10, preview: 18, count: 2 });
});

test("listGeometry: a short side-by-side popup keeps its preview", () => {
  const g = listGeometry({
    columns: 200,
    rows: 20,
    total: 10,
    selected: 0,
    prevOffset: 0,
  });
  assertEquals({ shown: g.previewShown, list: g.listWidth }, {
    shown: true,
    list: 120,
  });
});

test("listGeometry: p hides a side-by-side preview and the list takes the width", () => {
  const g = listGeometry({
    columns: 200,
    rows: 50,
    total: 2,
    selected: 0,
    prevOffset: 0,
    usageRows: 3,
    previewOverride: false,
  });
  assertEquals(
    { shown: g.previewShown, list: g.listWidth, preview: g.previewWidth },
    { shown: false, list: 200, preview: 0 },
  );
  assertEquals(cardIndexAt(g, { x: 150, y: 1 }), 0);
});

test("listGeometry: an empty list ignores the auto rule and p", () => {
  for (const previewOverride of [null, false]) {
    const g = listGeometry({
      columns: 121,
      rows: 20,
      total: 0,
      selected: 0,
      prevOffset: 0,
      usageRows: 3,
      previewOverride,
    });
    assertEquals(
      { body: g.bodyHeight, preview: g.previewRows },
      { body: 13, preview: 3 },
      String(previewOverride),
    );
  }
});

test("splitLayout: preview drops once the width is too thin", () => {
  assertEquals(splitLayout(13), {
    stacked: true,
    listWidth: 13,
    previewWidth: 0,
  });
  assertEquals(splitLayout(14), {
    stacked: true,
    listWidth: 14,
    previewWidth: 14,
  });
});

test("usageRowWidth: the sub-slot sum is 60 with bars and 42 without", () => {
  const base = { cols: ["5h", "7d"], agentW: 8, labelW: 2 };
  assertEquals(usageRowWidth({ ...base, bars: true }), 60);
  assertEquals(usageRowWidth({ ...base, bars: false }), 42);
});

test("usageLayout: bars survive at the exact row width and drop one cell under", () => {
  const usages = [mkUsage("claude"), mkCodex7d()];
  assertEquals(usageLayout(usages, 60)?.bars, true);
  assertEquals(usageLayout(usages, 59)?.bars, false);
});

test("usageLayout: columns are the union in encounter order", () => {
  assertEquals(usageLayout([mkCodex7d(), mkUsage("claude")], WIDE)?.cols, [
    "7d",
    "5h",
  ]);
  assertEquals(usageLayout([mkUsage("claude"), mkCodex7d()], WIDE)?.cols, [
    "5h",
    "7d",
  ]);
});

test("usageLayout: agent and label columns size to their widest member", () => {
  const layout = usageLayout([mkUsage("claude"), mkCodex7d()], WIDE);
  assertEquals(layout?.agentW, 8);
  assertEquals(layout?.labelW, 2);
});

test("usageLayout: no agent with windows yields no layout", () => {
  assertEquals(usageLayout([], WIDE), null);
  assertEquals(usageLayout([mkUsage("claude", { windows: [] })], WIDE), null);
});

test("usageRows: one row per agent, agents without windows skipped", () => {
  const rows = usageRows(
    [mkUsage("claude"), mkUsage("opencode", { windows: [] }), mkCodex7d()],
    USAGE_NOW,
    WIDE,
  );
  assertEquals(rows.length, 2);
  assertEquals(rowText(rows[0]).startsWith("claude"), true);
  assertEquals(rowText(rows[1]).startsWith("codex"), true);
});

test("usageRows: a missing window leaves a same-width gap so 7d stays aligned", () => {
  const [claude, codex] = usageRows(
    [mkUsage("claude"), mkCodex7d()],
    USAGE_NOW,
    WIDE,
  );
  assertEquals(colStart(claude, "7d"), 34);
  assertEquals(colStart(codex, "7d"), 34);
});

test("usageRows: the 7d column stays aligned once bars are dropped", () => {
  const [claude, codex] = usageRows(
    [mkUsage("claude"), mkCodex7d()],
    USAGE_NOW,
    59,
  );
  assertEquals(colStart(claude, "7d"), 25);
  assertEquals(colStart(codex, "7d"), 25);
});

test("usageRows: bars appear only when the row width fits the budget", () => {
  const withBars = usageRows([mkUsage("claude")], USAGE_NOW, WIDE);
  const without = usageRows([mkUsage("claude")], USAGE_NOW, 59);
  assertEquals(rowText(withBars[0]).includes("━"), true);
  assertEquals(rowText(withBars[0]).includes("─"), true);
  assertEquals(rowText(without[0]).includes("━"), false);
  assertEquals(rowText(without[0]).includes("─"), false);
});

// --- Stacked Usage card (sidebar) ---

// The sidebar's 48-column card leaves 44 cells inside the border.
const SIDEBAR_INNER = 44;

// The three agents the sidebar shows today: claude has no 5h window, codex is
// pinned at 100 % on both, and agy gemini resets its 5h in 3h52m.
function mkSidebarUsages(): AgentUsage[] {
  return [
    mkUsage("claude", {
      windows: [{ label: "7d", usedPct: 62, resetsAt: USAGE_NOW + 500000 }],
    }),
    mkUsage("codex", {
      windows: [
        { label: "5h", usedPct: 100, resetsAt: USAGE_NOW + 42 * 60 + 30 },
        { label: "7d", usedPct: 100, resetsAt: USAGE_NOW + 300000 },
      ],
    }),
    mkUsage("agy gemini", {
      windows: [
        { label: "5h", usedPct: 6, resetsAt: USAGE_NOW + 3 * 3600 + 52 * 60 },
        { label: "7d", usedPct: 13, resetsAt: USAGE_NOW + 300000 },
      ],
    }),
  ];
}

test("usageStackedRows: one row per agent, the 7d bar taking what is left", () => {
  const rows = usageStackedRows(mkSidebarUsages(), USAGE_NOW, SIDEBAR_INNER);
  assertEquals(rows.map(rowText), [
    "claude     " + "━".repeat(10) + "─".repeat(6) + "  62% 5h" + " ".repeat(9),
    "codex      " + "━".repeat(16) + " 100% 5h 100% 42m",
    "agy gemini " + "━".repeat(2) + "─".repeat(14) + "  13% 5h   6%  4h",
  ]);
  for (const row of rows) {
    assertEquals(stringCells(rowText(row)), SIDEBAR_INNER);
  }
});

test("usageStackedRows: an agent without a 5h window leaves its slots blank", () => {
  const [claude] = usageStackedRows(
    mkSidebarUsages(),
    USAGE_NOW,
    SIDEBAR_INNER,
  );
  assertEquals(rowText(claude).endsWith(" 5h" + " ".repeat(9)), true);
  assertEquals(rowText(claude).includes("–"), false);
});

test("usageStackedRows: an expired window shows -- with no bar and no time", () => {
  const expired = mkUsage("codex", {
    windows: [
      { label: "5h", usedPct: 42, resetsAt: USAGE_NOW - 10 },
      { label: "7d", usedPct: 13, resetsAt: USAGE_NOW - 10 },
    ],
  });
  const text = rowText(
    usageStackedRows([expired], USAGE_NOW, SIDEBAR_INNER)[0],
  );
  assertEquals(text.includes("━"), false);
  assertEquals(text.includes("─"), false);
  assertEquals(text.endsWith("  -- 5h   --    "), true, text);
});

test("usageStackedRows: alert colour from 80 % up on both numbers, time one step dimmer", () => {
  const usage = mkUsage("codex", {
    windows: [
      { label: "5h", usedPct: 79, resetsAt: USAGE_NOW + 6420 },
      { label: "7d", usedPct: 80, resetsAt: USAGE_NOW + 300000 },
    ],
  });
  const [row] = usageStackedRows([usage], USAGE_NOW, SIDEBAR_INNER);
  assertEquals(row.find((t) => t.text === " 80%")?.color, DOGRUN.err);
  assertEquals(row.find((t) => t.text.startsWith("━"))?.color, DOGRUN.err);
  assertEquals(row.find((t) => t.text === " 79%")?.color, DOGRUN.fgDim);
  assertEquals(row.find((t) => t.text === "  2h")?.color, DOGRUN.muted);
});

test("usageStackedRows: no staleness suffix", () => {
  const old = mkCodex7d({ updatedAt: USAGE_NOW - 3 * 86400 });
  const [row] = usageStackedRows([old], USAGE_NOW, SIDEBAR_INNER);
  assertEquals(rowText(row).includes("ago"), false);
});

test("usageStackedCardRows: edges plus one row per agent", () => {
  assertEquals(usageStackedCardRows(mkSidebarUsages()), 5);
  assertEquals(usageStackedCardRows([]), 0);
  assertEquals(usageStackedCardRows([mkUsage("claude", { windows: [] })]), 0);
});

// --- Preview footer (sidebar) ---

function mkFooterRow(overrides: Partial<PaneRow> = {}): PaneRow {
  return {
    paneId: "%1",
    target: "0:0.0",
    currentCommand: "claude",
    currentPath: "",
    agent: "claude",
    status: "running",
    startedAtSec: null,
    cwd: "",
    worktreeBranch: "",
    subagents: "",
    prompt: "",
    waitReason: "",
    currentTool: "",
    sessionId: "",
    lastTool: "",
    lastEditFile: "",
    lastActivityAtSec: null,
    currentToolSubject: "",
    lastToolSubject: "",
    lastToolError: "",
    contextUsedPct: null,
    userLabel: "",
    background: "",
    backgroundUntilSec: null,
    ...overrides,
  };
}

test("previewFooterTokens: agent, the wait reason, and the context %", () => {
  const tokens = previewFooterTokens(mkFooterRow({
    status: "waiting",
    waitReason: "permission",
    contextUsedPct: 34,
  }));
  assertEquals(rowText(tokens), "claude · permission · 34%");
  assertEquals(tokens.find((t) => t.text === "34%")?.color, DOGRUN.ok);
});

test("previewFooterTokens: the short status without a reason, no % without a value", () => {
  assertEquals(
    rowText(previewFooterTokens(mkFooterRow({ agent: "opencode" }))),
    "opencode · run",
  );
  assertEquals(
    rowText(
      previewFooterTokens(mkFooterRow({ status: "idle", contextUsedPct: 82 })),
    ),
    "claude · idle · 82%",
  );
  assertEquals(
    rowText(previewFooterTokens(mkFooterRow({ status: "waiting" }))),
    "claude · wait",
  );
});

function mkRowPr(overrides: Partial<PrInfo> = {}, others = 0): RowPr {
  return {
    primary: {
      repo: "o/r",
      number: 139,
      state: "OPEN",
      draft: false,
      mergedAtSec: null,
      author: "me",
      crossRepo: false,
      ci: "failure",
      passed: 3,
      total: 5,
      changesRequested: false,
      conflict: false,
      ...overrides,
    },
    others,
  };
}

test("previewFooterTokens: the PR after the state, the elapsed time last", () => {
  const row = mkFooterRow({
    status: "waiting",
    waitReason: "ci failed",
    contextUsedPct: 41,
    lastActivityAtSec: 1000 - 12 * 60,
    pr: mkRowPr({}, 2),
  });
  const tokens = previewFooterTokens(row, { now: 1000 });
  assertEquals(
    rowText(tokens),
    "claude · ci failed · \u{F407} #139 3/5 +2 · 41% · 12m",
  );
  assertEquals(
    tokens.find((t) => t.text === "\u{F407}")?.color,
    STATUS_META.error.color,
  );
  assertEquals(tokens.find((t) => t.text === " #139 3/5")?.color, DOGRUN.fgDim);
  assertEquals(
    rowText(previewFooterTokens(row, { now: 1000, stale: true })),
    "claude · ci failed · \u{F407} #139 3/5 +2 stale · 41% · 12m",
  );
});

test("previewFooterTokens: a short edge drops the elapsed time, then the %, then bg, never the PR", () => {
  const row = mkFooterRow({
    background: "agent 2",
    contextUsedPct: 63,
    startedAtSec: 1000 - 3600,
    pr: mkRowPr({ ci: "pending", total: 0 }),
  });
  const full = "claude · run · \u{F407} #139 · bg: agent 2 · 63% · 1h";
  const at = (budget: number) =>
    rowText(previewFooterTokens(row, { now: 1000, budget }));
  assertEquals(at(stringCells(full)), full);
  assertEquals(
    at(stringCells(full) - 1),
    "claude · run · \u{F407} #139 · bg: agent 2 · 63%",
  );
  const withBg = "claude · run · \u{F407} #139 · bg: agent 2";
  assertEquals(at(stringCells(withBg) + 3), withBg);
  assertEquals(at(10), "claude · run · \u{F407} #139");
});

test("prMark: the colour of the most urgent state, merged and draft by shape", () => {
  assertEquals(prMark(mkRowPr().primary).color, STATUS_META.error.color);
  assertEquals(prMark(mkRowPr({ ci: "pending" }).primary).color, DOGRUN.sandy);
  assertEquals(prMark(mkRowPr({ ci: "success" }).primary).color, DOGRUN.ok);
  assertEquals(
    prMark(mkRowPr({ ci: "success", draft: true }).primary),
    { icon: "\u{F4DD}", color: DOGRUN.muted },
  );
  assertEquals(
    prMark(mkRowPr({ ci: "failure", draft: true }).primary).color,
    STATUS_META.error.color,
  );
  assertEquals(prMark(mkRowPr({ state: "MERGED" }).primary).icon, "\u{F419}");
});

test("usageRows: a countdown rides the 5h window alone", () => {
  const [row] = usageRows([mkUsage("claude")], USAGE_NOW, WIDE);
  const text = rowText(row);
  assertEquals(text.split(COUNTDOWN_ICON).length - 1, 1);
  assertStringIncludes(text, `${COUNTDOWN_ICON} 1h47m`);
});

test("usageRows: a used window lights at least one cell", () => {
  const barOf = (pct: number) => {
    const usage = mkUsage("claude", {
      windows: [{ label: "5h", usedPct: pct, resetsAt: USAGE_NOW + 6420 }],
    });
    return rowText(usageRows([usage], USAGE_NOW, WIDE)[0]);
  };
  assertStringIncludes(barOf(1), "5h ━─────── ");
  assertStringIncludes(barOf(0), "5h ──────── ");
  assertStringIncludes(barOf(100), "5h ━━━━━━━━ ");
});

test("usageRows: an expired window drops its bar and countdown but keeps the slots", () => {
  const expired = mkUsage("claude", {
    windows: [
      { label: "5h", usedPct: 42, resetsAt: USAGE_NOW - 10 },
      { label: "7d", usedPct: 13, resetsAt: USAGE_NOW + 500000 },
    ],
  });
  const [row] = usageRows([expired, mkCodex7d()], USAGE_NOW, WIDE);
  const text = rowText(row);
  assertStringIncludes(text, "--");
  assertEquals(text.includes(COUNTDOWN_ICON), false);
  // The reserved bar and countdown slots keep the later column in place.
  assertEquals(colStart(row, "7d"), 34);
});

test("usageRows: only a percentage at or above 80 takes the alert color", () => {
  const usage = mkUsage("claude", {
    windows: [
      { label: "5h", usedPct: 79, resetsAt: USAGE_NOW + 6420 },
      { label: "7d", usedPct: 80, resetsAt: USAGE_NOW + 500000 },
    ],
  });
  const [row] = usageRows([usage], USAGE_NOW, WIDE);
  const alerted = row.filter((t) => t.color === DOGRUN.err).map((t) => t.text);
  assertEquals(alerted, ["━━━━━━", " 80%"]);
  assertEquals(row.find((t) => t.text === " 79%")?.color, DOGRUN.fgDim);
});

test("usageRows: the unused track is dimmer than the filled run", () => {
  const [row] = usageRows([mkUsage("claude")], USAGE_NOW, WIDE);
  const track = row.find((t) => t.text.startsWith("─"));
  const filled = row.find((t) => t.text.startsWith("━"));
  assertEquals(track?.color, DOGRUN.dim);
  assertEquals(filled?.color, DOGRUN.fgDim);
});

test("usageRows: stale data carries an age suffix, fresh data does not", () => {
  const stale = mkUsage("claude", { updatedAt: USAGE_NOW - 29 * 86400 });
  assertStringIncludes(
    rowText(usageRows([stale], USAGE_NOW, WIDE)[0]),
    "(29d ago)",
  );
  assertEquals(
    rowText(usageRows([mkUsage("claude")], USAGE_NOW, WIDE)[0]).includes("ago"),
    false,
  );
});

test("clampUsageTokens: budget with slack keeps every token", () => {
  const [row] = usageRows([mkUsage("claude")], USAGE_NOW, WIDE);
  assertEquals(clampUsageTokens(row, 200), row);
});

test("clampUsageTokens: trims the straddling token and drops the rest", () => {
  const [row] = usageRows([mkUsage("claude")], USAGE_NOW, WIDE);
  const clamped = clampUsageTokens(row, 10);
  const text = clamped.map((t) => t.text).join("");
  assertEquals(stringCells(text) <= 10, true);
  assertEquals(text.startsWith("claude"), true);
});

test("clampUsageTokens: zero budget yields nothing", () => {
  const [row] = usageRows([mkUsage("claude")], USAGE_NOW, WIDE);
  assertEquals(clampUsageTokens(row, 0), []);
});

test("clampUsageTokens: a row one cell over budget is truncated, not wrapped", () => {
  // usageRows reserves the stale suffix on every row but only emits it when the
  // file is actually stale, so the over-budget case has to be built by hand.
  const stale = mkUsage("claude", { updatedAt: USAGE_NOW - 29 * 86400 });
  const [row] = usageRows([stale], USAGE_NOW, 60);
  const full = stringCells(rowText(row));
  assertEquals(full, 60);
  const text = clampUsageTokens(row, full - 1).map((t) => t.text).join("");
  assertEquals(stringCells(text), full - 1);
  assertEquals(text.endsWith("…"), true);
});

// --- nextWaitingIndex ---

function statusRows(...statuses: PaneRow["status"][]): PaneRow[] {
  return statuses.map((status, i) => ({
    ...parseRow(`%${i}${"\x1f".repeat(24)}`)!,
    status,
  }));
}

test("nextWaitingIndex: skips non-waiting rows forward", () => {
  const rows = statusRows("running", "idle", "waiting", "waiting");
  assertEquals(nextWaitingIndex(rows, 0), 2);
  assertEquals(nextWaitingIndex(rows, 2), 3);
});

test("nextWaitingIndex: wraps past the end", () => {
  assertEquals(
    nextWaitingIndex(statusRows("waiting", "idle", "running"), 1),
    0,
  );
});

test("nextWaitingIndex: the only waiting row selected stays put", () => {
  assertEquals(nextWaitingIndex(statusRows("idle", "waiting"), 1), 1);
});

test("nextWaitingIndex: no waiting row → no move", () => {
  assertEquals(nextWaitingIndex(statusRows("running", "idle"), 1), 1);
  assertEquals(nextWaitingIndex([], 0), 0);
});

test("nextWaitingIndex: skips a labeled waiting row", () => {
  const rows = statusRows("idle", "waiting", "waiting");
  rows[1] = { ...rows[1], userLabel: "parked" };
  assertEquals(nextWaitingIndex(rows, 0), 2);
  assertEquals(nextWaitingIndex(rows, 2), 2);
  rows[2] = { ...rows[2], userLabel: "review" };
  assertEquals(nextWaitingIndex(rows, 0), 0);
});

// --- mergePendingLabels / labelWithPending ---

function sessionRow(
  paneId: string,
  sessionId: string,
  userLabel: PaneRow["userLabel"],
): PaneRow {
  return {
    ...parseRow(`${paneId}${"\x1f".repeat(24)}`)!,
    sessionId,
    userLabel,
  };
}

test("mergePendingLabels: keeps the written label until tmux returns it", () => {
  const pending = new Map<string, PendingLabel>([
    ["%1", { label: "review", sessionId: "s1" }],
  ]);
  const stale = mergePendingLabels([sessionRow("%1", "s1", "")], pending);
  assertEquals(stale[0].userLabel, "review");
  assertEquals(pending.has("%1"), true);
  const caught = mergePendingLabels(
    [sessionRow("%1", "s1", "review")],
    pending,
  );
  assertEquals(caught[0].userLabel, "review");
  assertEquals(pending.has("%1"), false);
});

test("mergePendingLabels: a label written for a session the pane left is dropped", () => {
  const pending = new Map<string, PendingLabel>([
    ["%1", { label: "review", sessionId: "s1" }],
  ]);
  const merged = mergePendingLabels([sessionRow("%1", "s2", "")], pending);
  assertEquals(merged[0].userLabel, "");
  assertEquals(pending.has("%1"), false);
});

test("labelWithPending: the pending label only for the session it was written for", () => {
  const pending: PendingLabel = { label: "parked", sessionId: "s1" };
  assertEquals(labelWithPending(sessionRow("%1", "s1", ""), pending), "parked");
  assertEquals(
    labelWithPending(sessionRow("%1", "s2", "review"), pending),
    "review",
  );
  assertEquals(
    labelWithPending(sessionRow("%1", "s1", "review"), undefined),
    "review",
  );
});

// --- matchesWaitFilter ---

const NONE_KEPT: ReadonlySet<string> = new Set();

test("matchesWaitFilter: unlabeled waiting and idle rows pass, other statuses do not", () => {
  assertEquals(
    statusRows("waiting", "idle", "running", "error", "").map((r) =>
      matchesWaitFilter(r, NONE_KEPT)
    ),
    [true, true, false, false, false],
  );
});

test("matchesWaitFilter: any user label hides a waiting or idle row", () => {
  const [waiting, idle] = statusRows("waiting", "idle");
  for (const label of USER_LABEL_CYCLE.filter((l) => l !== "")) {
    assertEquals(
      matchesWaitFilter({ ...waiting, userLabel: label }, NONE_KEPT),
      false,
      label,
    );
    assertEquals(
      matchesWaitFilter({ ...idle, userLabel: label }, NONE_KEPT),
      false,
      label,
    );
  }
});

test("matchesWaitFilter: a row labeled during the filter stays while its status still matches", () => {
  const rows = statusRows("waiting", "running", "error", "");
  const kept = new Set(rows.map((r) => r.paneId));
  assertEquals(
    rows.map((r) => matchesWaitFilter({ ...r, userLabel: "parked" }, kept)),
    [true, false, false, false],
  );
});

test("matchesWaitFilter: a startup Codex row is idle and unlabeled", () => {
  const [row] = statusRows("");
  assertEquals(
    matchesWaitFilter(
      { ...row, startup: true, agent: "codex", status: "idle" },
      NONE_KEPT,
    ),
    true,
  );
});

// --- nextCycleIndex / enterTarget ---

function labeledRows(...labels: PaneRow["userLabel"][]): PaneRow[] {
  return labels.map((userLabel, i) => ({
    ...parseRow(`%${i}${"\x1f".repeat(24)}`)!,
    userLabel,
  }));
}

test("nextCycleIndex: steps to the next row and wraps past the end", () => {
  const rows = labeledRows("", "", "");
  assertEquals(nextCycleIndex(rows, 0), 1);
  assertEquals(nextCycleIndex(rows, 2), 0);
});

test("nextCycleIndex: skips labeled rows", () => {
  const rows = labeledRows("", "parked", "review", "");
  assertEquals(nextCycleIndex(rows, 0), 3);
  assertEquals(nextCycleIndex(rows, 3), 0);
});

test("nextCycleIndex: stays put when no other row qualifies", () => {
  assertEquals(nextCycleIndex(labeledRows("", "parked", "pending"), 0), 0);
  assertEquals(nextCycleIndex(labeledRows("review", "parked"), 1), 1);
  assertEquals(nextCycleIndex(labeledRows(""), 0), 0);
  assertEquals(nextCycleIndex([], 0), 0);
});

test("enterTarget: the selected row, or the row an auto move just left", () => {
  const rows = labeledRows("", "", "");
  const move = { at: 10_000, from: "%0" };
  assertEquals(enterTarget(rows, 1, null, 10_100)?.paneId, "%1");
  assertEquals(enterTarget(rows, 1, move, 10_499)?.paneId, "%0");
  assertEquals(enterTarget(rows, 1, move, 10_500)?.paneId, "%1");
  // The row the move left has closed since: the selected row stands.
  assertEquals(
    enterTarget(rows, 1, { at: 10_000, from: "%9" }, 10_100)?.paneId,
    "%1",
  );
  assertEquals(enterTarget([], 0, null, 0), null);
});

// --- hintTokens ---

const hintText = (
  filterEnabled: boolean,
  screen: "agents" | "free" = "agents",
  empty = false,
  autoRemaining: number | null = null,
) =>
  hintTokens({ filterEnabled, autoRemaining, screen, empty }).map((t) => t.text)
    .join("");
const agentHints = {
  filterEnabled: false,
  autoRemaining: null,
  screen: "agents",
  empty: false,
} as const;

test("hintTokens: a toggles the auto-cycle, whose pill counts down", () => {
  const off = hintText(false);
  assertStringIncludes(off, " auto");
  assertEquals(off.includes(" stop"), false);
  assertEquals(off.includes(" auto 3s "), false);
  const on = hintText(false, "agents", false, 3);
  assertEquals(on.startsWith(" auto 3s ", 1), true);
  assertStringIncludes(on, " stop");
  const both = hintText(true, "agents", false, 3);
  assertEquals(both.indexOf(" auto 3s ") < both.indexOf(" wait/idle "), true);
});

test("hintTokens: the agent list leads with n w f m p a and leaves out Enter, j k and q", () => {
  const text = hintText(false);
  const order = [
    " next wait",
    " filter",
    " free",
    " label",
    " preview",
    " auto",
  ].map((label) => text.indexOf(label));
  assertEquals(
    order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])),
    true,
    text,
  );
  for (const absent of ["jump", "move", "quit", ENTER_ICON]) {
    assertEquals(text.includes(absent), false, absent);
  }
});

test("hintTokens: a row too wide for the list is drawn compact", () => {
  const at = (width: number, state: HintState = agentHints) =>
    hintTokens(state, width).map((t) => t.text).join("");
  // The 48-column sidebar.
  assertEquals(at(48), "n wait w filter f free m label p preview a auto");
  assertEquals(stringCells(at(48)), 47);
  // Compact keys sit on the chip fill without the rounded caps.
  const chip = hintTokens(agentHints, 48).find((t) => t.text === "n")!;
  assertEquals(chip.backgroundColor, DOGRUN.bgChip);
  // The list of a 152-column popup beside its preview has 90 columns, and
  // keeps the full row.
  assertEquals(at(90).includes("next wait"), true, at(90));
  assertEquals(at(90).endsWith(" auto"), true, at(90));
  assertEquals(at(73).includes("next wait"), false, at(73));
});

test("hintTokens: what the compact row cannot hold is dropped whole from the right", () => {
  const at = (width: number, state: HintState = agentHints) =>
    hintTokens(state, width).map((t) => t.text).join("");
  assertEquals(at(40), "n wait w filter f free m label p preview");
  const pills = at(48, { ...agentHints, autoRemaining: 3 });
  assertEquals(pills.endsWith(" label"), true, pills);
  assertEquals(stringCells(pills) <= 48, true, pills);
  assertEquals(pills.includes("…"), false, pills);
  assertEquals(at(5), "");
});

test("hintTokens: the wait/idle pill and `clear` appear only with the filter on", () => {
  assertEquals(hintText(false).includes("wait/idle"), false);
  assertStringIncludes(hintText(false), " filter");
  assertStringIncludes(hintText(true), "wait/idle");
  assertStringIncludes(hintText(true), " clear");
});

test("hintTokens: the agent list names f as the way to the free windows", () => {
  const text = hintText(false);
  assertStringIncludes(text, " free   ");
  assertEquals(text.includes("free windows"), false);
});

test("hintTokens: the free view keeps only the keys that act there", () => {
  const text = hintText(true, "free");
  assertStringIncludes(text, " free windows ");
  assertStringIncludes(text, " agents   ");
  assertEquals(text.endsWith(" preview"), true, text);
  for (
    const absent of [
      "next wait",
      "filter",
      "clear",
      "label",
      "wait/idle",
      "jump",
      "quit",
    ]
  ) {
    assertEquals(text.includes(absent), false, absent);
  }
});

test("hintTokens: key chips carry the chip fill", () => {
  const chip = hintTokens(agentHints).find((t) => t.text === "n")!;
  assertEquals(chip.backgroundColor, DOGRUN.bgChip);
});

test("hintTokens: an empty list keeps only the keys that still act", () => {
  const labels = (text: string) =>
    [
      "next wait",
      "clear",
      " free",
      "agents",
      "label",
      "preview",
      " auto",
    ]
      .filter((label) => text.includes(label));
  assertEquals(labels(hintText(false, "agents", true)), [" free"]);
  assertEquals(labels(hintText(true, "agents", true)), ["clear", " free"]);
  // " free" here is the pill's " free windows ".
  assertEquals(labels(hintText(false, "free", true)), [" free", "agents"]);
  assertStringIncludes(hintText(false, "free", true), " free windows ");
});

// --- emptyMessage ---

test("emptyMessage: a screen with rows has none", () => {
  assertEquals(emptyMessage({ screen: "agents", agents: 2, shown: 2 }), null);
  assertEquals(emptyMessage({ screen: "free", agents: 0, shown: 1 }), null);
});

test("emptyMessage: no agent pane at all", () => {
  assertEquals(
    emptyMessage({ screen: "agents", agents: 0, shown: 0 })?.title,
    "No agents",
  );
});

test("emptyMessage: the filter hid every agent, and says how many", () => {
  assertEquals(emptyMessage({ screen: "agents", agents: 3, shown: 0 }), {
    title: "No unlabeled agents waiting or idle",
    detail: "3 agents are hidden by the filter",
  });
  assertEquals(
    emptyMessage({ screen: "agents", agents: 1, shown: 0 })?.detail,
    "1 agent is hidden by the filter",
  );
});

test("emptyMessage: a list tmux did not answer for names the server, not the agents", () => {
  const message = emptyMessage({
    tmuxError: "no server running on /tmp/tmux-501/default\nsecond line",
    screen: "agents",
    agents: 0,
    shown: 0,
  });
  assertEquals(message, {
    title: "tmux server not running",
    detail: "no server running on /tmp/tmux-501/default",
  });
  assertEquals(
    emptyMessage({ tmuxError: "x", screen: "free", agents: 0, shown: 0 })
      ?.title,
    "tmux server not running",
  );
  assertEquals(
    emptyMessage({ tmuxError: null, screen: "agents", agents: 0, shown: 0 })
      ?.title,
    "No agents",
  );
});

test("emptyMessage: the free screen ignores the agent count", () => {
  assertEquals(
    emptyMessage({ screen: "free", agents: 3, shown: 0 })?.title,
    "No free windows",
  );
});

// --- visibleWindow ---

test("visibleWindow: a list that fits shows every card without indicators", () => {
  assertEquals(visibleWindow(0, 0, 10, 0), {
    offset: 0,
    count: 0,
    above: 0,
    below: 0,
    scrolling: false,
  });
  // 5 cards × 4 rows = 20.
  assertEquals(visibleWindow(5, 4, 20, 0).scrolling, false);
  assertEquals(visibleWindow(5, 4, 20, 0).count, 5);
});

test("visibleWindow: one row short scrolls and reserves both indicators", () => {
  // 19 rows: 2 indicators + 4 cards (16 rows).
  assertEquals(visibleWindow(5, 0, 19, 0), {
    offset: 0,
    count: 4,
    above: 0,
    below: 1,
    scrolling: true,
  });
});

test("visibleWindow: the cards plus indicators never exceed the height", () => {
  for (let height = 0; height <= 60; height++) {
    const view = visibleWindow(40, 0, height, 0);
    const rows = (view.scrolling ? 2 : 0) + view.count * 4;
    assertEquals(rows <= height, true, `height=${height} rows=${rows}`);
  }
});

test("visibleWindow: capacity covers each remainder of (height - 2) / 4", () => {
  assertEquals(visibleWindow(20, 0, 22, 0).count, 5);
  assertEquals(visibleWindow(20, 0, 23, 0).count, 5);
  assertEquals(visibleWindow(20, 0, 24, 0).count, 5);
  assertEquals(visibleWindow(20, 0, 25, 0).count, 5);
  assertEquals(visibleWindow(20, 0, 26, 0).count, 6);
});

test("visibleWindow: selecting the last card scrolls just far enough", () => {
  assertEquals(visibleWindow(20, 19, 48, 0), {
    offset: 9,
    count: 11,
    above: 9,
    below: 0,
    scrolling: true,
  });
});

test("visibleWindow: moving inside the window keeps the offset", () => {
  assertEquals(visibleWindow(20, 12, 48, 5).offset, 5);
  assertEquals(visibleWindow(20, 4, 48, 5).offset, 4);
});

test("visibleWindow: a shrinking list clamps a stale offset", () => {
  // Offset 10 was valid for 30 cards; with 15 the window can start at 4 at most.
  assertEquals(visibleWindow(15, 5, 48, 10).offset, 4);
});

test("visibleWindow: too short for the indicators shows the selected card alone", () => {
  for (const height of [4, 5]) {
    assertEquals(visibleWindow(10, 7, height, 0), {
      offset: 7,
      count: 1,
      above: 0,
      below: 0,
      scrolling: false,
    });
  }
});

test("visibleWindow: too short for a card shows none", () => {
  for (const height of [0, 1, 3]) {
    const view = visibleWindow(10, 7, height, 0);
    assertEquals({ count: view.count, scrolling: view.scrolling }, {
      count: 0,
      scrolling: false,
    });
  }
});

test("bodyHeightFor: a short popup keeps the top blank row", () => {
  assertEquals(bodyHeightFor(24), 21);
});

test("parsePreviewOption: on and off are the popup's last p, anything else is unset", () => {
  assertEquals(parsePreviewOption("on"), true);
  assertEquals(parsePreviewOption("off"), false);
  assertEquals(parsePreviewOption(" on\n"), true);
  assertEquals(parsePreviewOption("off\n"), false);
  assertEquals(parsePreviewOption(""), null);
  assertEquals(parsePreviewOption("yes"), null);
});

test("clientPaneOf: the pane of the client whose tty matches, else null", () => {
  const out = "/dev/ttys000\x1f%7\n/dev/ttys012\x1f%3\n";
  assertEquals(clientPaneOf(out, "/dev/ttys012"), "%3");
  assertEquals(clientPaneOf(out, "/dev/ttys000"), "%7");
  assertEquals(clientPaneOf(out, "/dev/ttys999"), null);
  assertEquals(clientPaneOf(out, "/dev/ttys01"), null);
  assertEquals(clientPaneOf("", "/dev/ttys000"), null);
});

test("clientPaneOf: with no tty, display-message's client, none when it names none", () => {
  assertEquals(clientPaneOf("/dev/ttys012\x1f%3\n", null), "%3");
  assertEquals(clientPaneOf("\x1f%0\n", null), null);
  assertEquals(clientPaneOf("", null), null);
});

test("parsePrefixKey: only a Ctrl+letter prefix enables the close chord", () => {
  assertEquals(parsePrefixKey("C-s\n"), "s");
  assertEquals(parsePrefixKey("C-b"), "b");
  assertEquals(parsePrefixKey("C-m"), null);
  assertEquals(parsePrefixKey("M-a"), null);
  assertEquals(parsePrefixKey("None"), null);
  assertEquals(parsePrefixKey(""), null);
});

// --- mouse ---

test("parseMouse: an SGR report becomes a 0-based press or release", () => {
  assertEquals(parseMouse("[<0;3;6M"), {
    button: MOUSE_LEFT,
    x: 2,
    y: 5,
    press: true,
  });
  assertEquals(parseMouse("[<0;3;6m")?.press, false);
  assertEquals(parseMouse("[<65;1;1M")?.button, MOUSE_WHEEL_DOWN);
  assertEquals(parseMouse("[<64;1;1M")?.button, MOUSE_WHEEL_UP);
  assertEquals(parseMouse("[<2;1;1M")?.button, MOUSE_RIGHT);
});

test("parseMouse: anything but a whole SGR report is not a mouse event", () => {
  assertEquals(parseMouse("m"), null);
  assertEquals(parseMouse("M"), null);
  assertEquals(parseMouse("[<0;3;6"), null);
  assertEquals(parseMouse("[M !!"), null);
  assertEquals(parseMouse("[A"), null);
});

// The three sizes below are the ones the e2e scenarios render at, so the
// expected rows match what S41 / S42 / S43 see on screen.
const geometryAt = (
  columns: number,
  rows: number,
  total: number,
  selected = 0,
) => listGeometry({ columns, rows, total, selected, prevOffset: 0 });

test("cardIndexAt: full cards own their padding rows", () => {
  const g = geometryAt(200, 50, 2);
  assertEquals(cardIndexAt(g, { x: 0, y: 0 }), null);
  assertEquals(cardIndexAt(g, { x: 0, y: 1 }), 0);
  assertEquals(cardIndexAt(g, { x: 0, y: 4 }), 0);
  assertEquals(cardIndexAt(g, { x: 0, y: 5 }), 1);
  assertEquals(cardIndexAt(g, { x: 0, y: 8 }), 1);
  assertEquals(cardIndexAt(g, { x: 0, y: 9 }), null);
  // Hint bar on the last row.
  assertEquals(cardIndexAt(g, { x: 0, y: 49 }), null);
});

test("cardIndexAt: the preview column and the gutter are not cards", () => {
  const g = geometryAt(200, 50, 2);
  assertEquals(cardIndexAt(g, { x: g.listWidth - 1, y: 1 }), 0);
  assertEquals(cardIndexAt(g, { x: g.listWidth, y: 1 }), null);
});

test("cardIndexAt: a scrolled list skips the indicators and adds the offset", () => {
  const g = geometryAt(200, 50, 20, 15);
  assertEquals(g.view.offset, 5);
  assertEquals(cardIndexAt(g, { x: 0, y: 1 }), null);
  assertEquals(cardIndexAt(g, { x: 0, y: 2 }), 5);
  assertEquals(cardIndexAt(g, { x: 0, y: 45 }), 15);
  assertEquals(cardIndexAt(g, { x: 0, y: 46 }), null);
});

test("cardIndexAt: a 24-row popup keeps the top row and four-row cards", () => {
  const g = geometryAt(150, 24, 2);
  assertEquals(cardIndexAt(g, { x: 0, y: 0 }), null);
  for (const y of [1, 2, 3, 4]) assertEquals(cardIndexAt(g, { x: 0, y }), 0);
  for (const y of [5, 6, 7, 8]) assertEquals(cardIndexAt(g, { x: 0, y }), 1);
});

test("cardIndexAt: sidebar cards are four rows like the popup's", () => {
  const g = sidebarAt({ total: 2 });
  assertEquals(cardIndexAt(g, { x: 0, y: 0 }), null);
  for (const y of [1, 2, 3, 4]) assertEquals(cardIndexAt(g, { x: 0, y }), 0);
  for (const y of [5, 6, 7, 8]) assertEquals(cardIndexAt(g, { x: 0, y }), 1);
});

test("cardIndexAt: the stacked preview below the list is not a card", () => {
  // Cards on rows 1-8, blank list rows 9-14, gutter 15, preview from 16.
  const g = geometryAt(121, 40, 2);
  assertEquals(cardIndexAt(g, { x: 120, y: 8 }), 1);
  assertEquals(cardIndexAt(g, { x: 0, y: 9 }), null);
  assertEquals(cardIndexAt(g, { x: 0, y: 15 }), null);
  assertEquals(cardIndexAt(g, { x: 0, y: 16 }), null);
  assertEquals(cardIndexAt(g, { x: 0, y: 20 }), null);
});

test("cardIndexAt: a scrolled stacked list ends at its bottom indicator", () => {
  // Indicators on rows 1 and 14, cards on 2-13, preview from 16.
  const g = geometryAt(121, 40, 10);
  assertEquals(cardIndexAt(g, { x: 0, y: 13 }), 2);
  assertEquals(cardIndexAt(g, { x: 0, y: 14 }), null);
  assertEquals(cardIndexAt(g, { x: 0, y: 17 }), null);
});

test("inListArea: the stacked preview and the hint bar are outside the list", () => {
  // Two cards end at row 8; the list keeps a scrolling list's 14 rows.
  const g = geometryAt(121, 40, 2);
  assertEquals(inListArea(g, { x: 60, y: 14 }), true);
  assertEquals(inListArea(g, { x: 60, y: 15 }), false);
  assertEquals(inListArea(g, { x: 60, y: 20 }), false);
  assertEquals(inListArea(g, { x: 60, y: 39 }), false);
});

test("inListArea: the side-by-side preview column and the hint bar are outside the list", () => {
  const g = geometryAt(200, 50, 2);
  assertEquals(inListArea(g, { x: 0, y: 1 }), true);
  assertEquals(inListArea(g, { x: g.listWidth, y: 1 }), false);
  assertEquals(inListArea(g, { x: 0, y: 49 }), false);
});

// --- isKeyBurst ---

test("isKeyBurst: a run of navigation keys splits", () => {
  assertEquals(isKeyBurst("jj"), true);
  assertEquals(isKeyBurst("jjj"), true);
  assertEquals(isKeyBurst("kkn"), true);
  assertEquals(isKeyBurst("jjjjjjjj"), true);
});

test("isKeyBurst: Enter, quit and the toggles split along with them", () => {
  assertEquals(isKeyBurst("j\r"), true);
  assertEquals(isKeyBurst("\rj"), true);
  assertEquals(isKeyBurst("jj\r"), true);
  assertEquals(isKeyBurst("qq"), true);
  assertEquals(isKeyBurst("pp"), true);
  assertEquals(isKeyBurst("fwa"), true);
  // Typed before raw mode: the tty turned the Enter into LF.
  assertEquals(isKeyBurst("j\n"), true);
});

test("isKeyBurst: a terminal reply Ink stripped the ESC from does not", () => {
  // `\x1b[0n` (DSR) reaches useInput as `[0n`; splitting it would fire `n`.
  assertEquals(isKeyBurst("[0n"), false);
  assertEquals(isKeyBurst("[24;80R"), false);
});

test("isKeyBurst: pastes and single keys do not", () => {
  assertEquals(isKeyBurst("jjjjjjjjj"), false);
  assertEquals(isKeyBurst("j"), false);
  assertEquals(isKeyBurst("mm"), false);
  assertEquals(isKeyBurst("jm"), false);
  assertEquals(isKeyBurst("jM"), false);
  assertEquals(isKeyBurst("jx"), false);
  assertEquals(isKeyBurst(""), false);
});

// --- selection resolvers ---

test("wrapStep: moves and wraps at both ends", () => {
  const rows = statusRows("running", "running", "running");
  assertEquals(wrapStep(1)(0, rows), 1);
  assertEquals(wrapStep(1)(2, rows), 0);
  assertEquals(wrapStep(-1)(0, rows), 2);
  assertEquals(wrapStep(-1)(1, rows), 0);
});

test("clampStep: stops at both ends instead of wrapping", () => {
  const rows = statusRows("running", "running", "running");
  assertEquals(clampStep(1)(2, rows), 2);
  assertEquals(clampStep(-1)(0, rows), 0);
  assertEquals(clampStep(1)(0, rows), 1);
});

test("resolvers: a burst advances step by step", () => {
  const rows = statusRows("running", "running", "running", "running");
  let cur = 0;
  for (let i = 0; i < 3; i++) cur = wrapStep(1)(cur, rows);
  assertEquals(cur, 3);
  cur = 0;
  for (let i = 0; i < 3; i++) cur = clampStep(1)(cur, rows);
  assertEquals(cur, 3);
});

test("resolvers: a missing prevId resolves from index 0", () => {
  // App falls back to 0 when the selected pane left the list; the resolvers
  // must behave the same as they would on a real starting index.
  const rows = statusRows("running", "running");
  assertEquals(wrapStep(1)(0, rows), 1);
  assertEquals(clampStep(-1)(0, rows), 0);
  assertEquals(nextWaitingIndex(rows, 0), 0);
});

test("clampPreview: capture-pane's final newline does not take a row", () => {
  assertEquals(clampPreview("L1\nL2\nL3\n", 80, 2), "L2\nL3");
});

test("clampPreview: blank rows the pane itself ends with are kept", () => {
  assertEquals(clampPreview("L1\n\n\n", 80, 3), "L1\n\n");
});

// --- Background wait ---

test("expireBackground: a running pane keeps its wait until the deadline", () => {
  const row = mkFooterRow({ background: "shell 1", backgroundUntilSec: 200 });
  assertEquals(expireBackground(row, 199), row);
});

test("expireBackground: past the deadline the pane reads as the idle-prompt wait", () => {
  const out = expireBackground(
    mkFooterRow({ background: "shell 1", backgroundUntilSec: 200 }),
    200,
  );
  assertEquals(
    [out.status, out.waitReason, out.background, out.backgroundUntilSec],
    ["waiting", "idle prompt", "", null],
  );
});

test("expireBackground: a wait without a deadline (an agent, a cron) never lapses", () => {
  const row = mkFooterRow({ background: "agent 1", backgroundUntilSec: null });
  assertEquals(expireBackground(row, 9_999_999_999), row);
});

test("previewFooterTokens: a run waiting on background work names it", () => {
  assertEquals(
    rowText(previewFooterTokens(mkFooterRow({ background: "agent 1" }))),
    "claude · run · bg: agent 1",
  );
});

test("previewFooterTokens: the background summary uses the running tool color", () => {
  const tokens = previewFooterTokens(mkFooterRow({ background: "agent 1" }));
  assertEquals(
    tokens.find((t) => t.text === "bg: agent 1")?.color,
    DOGRUN.sandy,
  );
});
