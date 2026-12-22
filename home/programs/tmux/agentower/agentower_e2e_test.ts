import { assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import { test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { run } from "../../agents/lib/proc.ts";
import type { UsageAgent } from "../shared/agent-usage.ts";
import {
  agentCalls,
  attachClient,
  attachInnerClient,
  captureOutput,
  createClaudePane,
  createInnerAgentPane,
  innerCapture,
  innerEnv,
  innerPaths,
  innerTmux,
  listCards,
  paneExitCode,
  runInnerCli,
  sandboxEnv,
  sandboxHomePath,
  sendBurst,
  sendKey,
  setupInner,
  setupServer,
  shimCalls,
  spawnAgentower,
  spawnInnerPopup,
  spawnRestore,
  teardown,
  tmux,
  waitFor,
  waitForExit,
} from "./agentower_e2e_harness.ts";
import { MOUSE_WHEEL_DOWN } from "./agentower.tsx";
import { stringCells } from "./cell_width.ts";
import { parseEtime } from "./restore.ts";
import {
  createMemoFixture,
  FIXTURE_TASK,
  type MemoAgent,
} from "../../agents/memo/memo-test-fixture.ts";
import {
  beginSummaryPublication,
  publishSummary,
} from "../../agents/memo/summary-publisher.ts";

for (const cols of [120, 152]) {
  test(
    `S_SUMMARY_FLOW: memo results reach the installed popup at ${cols} columns`,
    async () => {
      await setupServer({ cols, rows: 50 });
      try {
        const homeDir = await sandboxHomePath();
        const fixtures = await Promise.all(
          (["claude", "codex", "opencode", "agy"] as MemoAgent[]).map((agent) =>
            createMemoFixture(agent, { homeDir })
          ),
        );
        const panes: string[] = [];
        for (const [i, f] of fixtures.entries()) {
          const pane = await createClaudePane({
            agent: f.id.agent,
            sessionId: f.id.sessionId,
            cwd: f.cwd,
            status: (["running", "waiting", "error", "idle"] as const)[i],
            prompt: `PROMPT-${f.id.agent}`,
            waitReason: i === 1 || i === 2 ? "確認が必要です" : "",
            currentTool: i ? "" : "Read",
          });
          panes.push(pane);
          await tmux([
            "set-option",
            "-p",
            "-t",
            pane,
            "@pane_worktree_branch",
            i === 2 ? "feature/long-summary-branch-name" : "main",
          ]);
          await tmux([
            "set-option",
            "-p",
            "-t",
            pane,
            "@pane_context_used_pct",
            String(35 + i * 15),
          ]);
        }
        const target = await spawnAgentower({
          env: {
            PATH: `${fixtures[0].bin}:${(await sandboxEnv()).PATH}`,
            FAKE_TRACE_FILE: fixtures[0].trace,
          },
        });
        assertStringIncludes(await captureOutput(target), "PROMPT-claude");
        for (const f of fixtures) assertEquals((await f.calls()).length, 0);
        for (const f of fixtures) {
          assertEquals((await f.invoke()).code, 0);
          await f.completed();
        }
        const before = process.env.AGENTOWER_SUMMARY_CAPTURE === "before";
        const out = before
          ? await captureOutput(target)
          : await waitFor(target, (o) =>
            o.split("\n").filter((line) =>
              line.includes(FIXTURE_TASK)
            )
              .length === fixtures.length);
        if (process.env.AGENTOWER_SUMMARY_CAPTURE) {
          const dir = join(
            import.meta.dirname,
            "../../../../.wadackel/qa/agentower-summary",
          );
          await mkdir(dir, { recursive: true });
          const stem = `${before ? "before" : "after"}-${cols}`;
          await writeFile(join(dir, `${stem}.txt`), out);
          await writeFile(
            join(dir, `${stem}.ansi`),
            await tmux(["capture-pane", "-p", "-e", "-t", target]),
          );
          console.log(`${stem}:\n${out}\nCAPTURE: ${join(dir, stem)}.ansi`);
        }
        for (const [i, f] of fixtures.entries()) {
          const status = [" run ", " wait ", " err ", " idle "][i];
          const card = listCards(out).find((c) => c.row1.includes(status));
          assertStringIncludes(card?.row1 ?? "", FIXTURE_TASK);
          assertFalse(card?.row1.includes("memo-project"));
          assertStringIncludes(card?.row2 ?? "", "memo-project");
          assertEquals((await f.calls()).length, 1);
        }
        assertStringIncludes(out, "確認が必要です");
        const ticket = await beginSummaryPublication(fixtures[0].id);
        await publishSummary(ticket, "更新されたセッション要約");
        await waitFor(target, (o) => o.includes("更新されたセッション要約"));
        await tmux([
          "set-option",
          "-p",
          "-t",
          panes[0],
          "@pane_session_id",
          "fresh-session",
        ]);
        await tmux([
          "set-option",
          "-p",
          "-t",
          panes[0],
          "@pane_prompt",
          "NEW-SESSION-PROMPT",
        ]);
        await waitFor(target, (o) =>
          o.includes("NEW-SESSION-PROMPT") &&
          !o.includes("更新されたセッション要約"));
        await sendKey(target, "Escape");
        await waitForExit();
      } finally {
        await teardown();
      }
    },
    60000,
  );
}

test("S68: startup Codex is idle, filterable and selectable before hook registration", async () => {
  await setupServer();
  const traceFile = join("/tmp", `agentower-startup-${randomUUID()}`);
  await writeFile(traceFile, "", { flag: "wx", mode: 0o600 });
  try {
    const id = "11111111-1111-4111-8111-111111111111";
    const pane = await createClaudePane({ agent: "codex" });
    await tmux(["set-option", "-p", "-u", "-t", pane, "@pane_agent"]);
    await tmux([
      "select-pane",
      "-t",
      pane,
      "-T",
      `codex | ${id.slice(0, 29)}... | startup`,
    ]);
    const agentower = await spawnAgentower({
      env: { AGENTOWER_TRACE: "1" },
      traceFile,
    });
    const out = await waitFor(
      agentower,
      (o) => selectedLine(o).includes(" idle ") && o.includes("codex · idle"),
    );
    assertFalse(out.includes("未入力"));
    assertEquals(
      (await tmux(["display-message", "-p", "-t", pane, "#{@pane_agent}"]))
        .trim(),
      "",
    );
    await sendKey(agentower, "m");
    const deadline = Date.now() + 2000;
    while (!(await readFile(traceFile, "utf8")).includes("input-received")) {
      if (Date.now() > deadline) {
        throw new Error("startup label key was not processed");
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await sendKey(agentower, "w");
    const filtered = await waitFor(agentower, (o) => o.includes("wait/idle"));
    assertStringIncludes(selectedLine(filtered), " idle ");
    assertEquals(
      (await tmux(["display-message", "-p", "-t", pane, "#{@pane_user_label}"]))
        .trim(),
      "",
    );
    await sendKey(agentower, "w");
    await waitFor(agentower, (o) => !o.includes("wait/idle"));
    for (
      const [key, value] of [
        ["@pane_agent", "codex"],
        ["@pane_session_id", id],
        ["@pane_status", "running"],
        ["@pane_prompt", "registered-S68"],
      ]
    ) {
      await tmux(["set-option", "-p", "-t", pane, key, value]);
    }
    const running = await waitFor(
      agentower,
      selectedIncludes("registered-S68"),
    );
    assertStringIncludes(selectedLine(running), " run ");
    assertEquals(listCards(running).length, 1);
    await sendKey(agentower, "m");
    await waitFor(agentower, (o) => selectedLine(o).includes("review"));
    await sendKey(agentower, "M");
    await tmux(["set-option", "-p", "-t", pane, "@pane_status", "idle"]);
    await waitFor(agentower, (o) => selectedLine(o).includes(" idle "));
    await sendKey(agentower, "Enter");
    await waitForExit();
    assertEquals(
      (await tmux(["display-message", "-p", "-t", pane, "#{pane_active}"]))
        .trim(),
      "1",
    );
  } finally {
    await teardown();
    await rm(traceFile);
  }
});

test("S69: startup discovery drops old session data and removes exited Codex", async () => {
  await setupServer();
  try {
    const pane = await createClaudePane({
      agent: "codex",
      status: "running",
      sessionId: "old-session",
      prompt: "old-prompt-S69",
      currentTool: "old-tool-S69",
      userLabel: "review",
      userLabelSession: "old-session",
      subagents: "old-child-S69:1",
    });
    await tmux([
      "select-pane",
      "-t",
      pane,
      "-T",
      "codex | 22222222-2222-4222-8222-22222... | new",
    ]);
    const shell = await createClaudePane({
      agent: "codex",
      liveCommand: false,
    });
    await tmux([
      "select-pane",
      "-t",
      shell,
      "-T",
      "codex | 33333333-3333-4333-8333-33333... | fake",
    ]);
    const agentower = await spawnAgentower();
    const out = await waitFor(
      agentower,
      (o) => selectedLine(o).includes(" idle "),
    );
    const rows = listCards(out).map((c) => `${c.row1}\n${c.row2}`).join("\n");
    for (
      const marker of [
        "old-prompt-S69",
        "old-tool-S69",
        "old-child-S69",
        "review",
      ]
    ) assertFalse(rows.includes(marker), marker);
    assertEquals(listCards(out).length, 1);
    await tmux(["kill-pane", "-t", pane]);
    // Not "no line says codex": the empty state names it as an agent to start.
    await waitFor(agentower, (o) => o.includes("No agents"));
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// Row 1 of the selected pane, which carries the prompt the scenarios identify
// panes by. The "▌" marker runs down all four rows of the selected card, and
// the first of them is the card's padding row, so row 1 is the second.
function selectedLine(out: string): string {
  return out.split("\n").filter((l) => l.includes("▌"))[1] ?? "";
}

const selectedIncludes = (marker: string) => (out: string) =>
  selectedLine(out).includes(marker);

function listStatuses(out: string): string[] {
  const rows = listCards(out).map((c) => c.row1);
  return ["run", "wait", "idle", "err"].filter((s) =>
    rows.some((l) => l.includes(` ${s} `))
  );
}

// S0: Smoke test — exercises the harness itself. No Claude panes in the
// session, so Agentower should immediately render "No agents" and
// exit cleanly on Escape. If this fails, the harness is broken — not Agentower.
test("S0: harness smoke (no panes)", async () => {
  await setupServer();
  try {
    const agentower = await spawnAgentower();
    const out = await captureOutput(agentower);
    assertStringIncludes(out, "No agents");
    await sendKey(agentower, "Escape");
    await waitForExit();
    // Sanity: harness made it to teardown without exception.
    assertEquals(true, true);
  } finally {
    await teardown();
  }
});

test("S2: waiting keeps the topic on row 1 and the reason on row 2", async () => {
  await setupServer();
  try {
    await createClaudePane({
      status: "waiting",
      waitReason: "perm-X",
      prompt: "ignore-X",
    });
    await createClaudePane({ status: "running", prompt: "go-Y" });
    const agentower = await spawnAgentower();
    const out = await captureOutput(agentower);
    assertStringIncludes(out, "perm-X");
    assertStringIncludes(out, "go-Y");
    const lines = listColumn(out);
    const row = lines.findIndex((line) => line.includes("ignore-X"));
    assertEquals(row >= 0, true);
    assertFalse(lines[row].includes("perm-X"));
    assertStringIncludes(lines[row + 1], "perm-X");
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S3: j/k and arrow keys move the "▌" selection marker between rows. Pointer is
// rendered by agentower.tsx:401 only on the row whose index matches state.
test("S3: navigation (Down/Up/jk moves the pointer)", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running", prompt: "row-a-xxx" });
    await createClaudePane({ status: "running", prompt: "row-b-yyy" });
    const agentower = await spawnAgentower();

    const initial = await captureOutput(agentower);
    assertStringIncludes(
      selectedLine(initial),
      "row-a-xxx",
    );

    await sendKey(agentower, "Down");
    await waitFor(agentower, selectedIncludes("row-b-yyy"));

    await sendKey(agentower, "k");
    await waitFor(agentower, selectedIncludes("row-a-xxx"));

    await sendKey(agentower, "j");
    await waitFor(agentower, selectedIncludes("row-b-yyy"));

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S4: Enter sends select-window + select-pane + switch-client (agentower.tsx:349-354).
// In a detached test server switch-client silently fails (no current client), so
// we only verify the select-window / select-pane side-effects via the tmux
// #{pane_active} / #{window_active} flags — both set regardless of attached clients.
//
// Also exercises the post-idle Enter path: a 2200ms wait (TICK_INTERVAL_MS=1000ms × 2+)
// lets App + Preview tick chains accumulate before Enter, so the regression
// catches event-loop drain stalls after jumpTo / Ink unmount.
test("S4: enter selects target window+pane", async () => {
  await setupServer();
  try {
    // paneA is the initial selection (index 0); paneB is the jump target.
    await createClaudePane({ status: "running", prompt: "row-a" });
    const paneB = await createClaudePane({
      status: "running",
      prompt: "row-b",
    });
    const agentower = await spawnAgentower();

    // Idle wait so App/Preview ticks accumulate before the Enter exit path.
    await new Promise((r) => setTimeout(r, 2200));

    // Move selection to paneB row.
    await sendKey(agentower, "Down");
    await waitFor(agentower, selectedIncludes("row-b"));

    await sendKey(agentower, "Enter");
    await waitForExit();

    const paneActive = (
      await tmux(["display-message", "-t", paneB, "-p", "#{pane_active}"])
    ).trim();
    const windowActive = (
      await tmux(["display-message", "-t", paneB, "-p", "#{window_active}"])
    ).trim();
    assertEquals(
      paneActive,
      "1",
      "paneB should be the active pane of its window",
    );
    assertEquals(
      windowActive,
      "1",
      "paneB's window should be the active window of the session",
    );
  } finally {
    await teardown();
  }
});

// S5: All four status short names render simultaneously, and a garbage
// (agent=shell) pane does NOT leak into the output. Doubles as regression
// detection for the `agent === "claude"` filter.
test("S5: multi-status + self-filter", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running" });
    await createClaudePane({ status: "waiting" });
    await createClaudePane({ status: "idle" });
    await createClaudePane({ status: "error" });
    await createClaudePane({ agent: "shell", prompt: "garbage-pane" });

    const agentower = await spawnAgentower();
    const out = await captureOutput(agentower);
    assertEquals(listStatuses(out), ["run", "wait", "idle", "err"]);
    assertFalse(
      out.includes("garbage-pane"),
      `shell pane leaked into multi-status capture:\n${out}`,
    );

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S1: A non-claude pane (agent="shell") must be filtered out by Agentower.
// fetchPanes keeps only `agent === "claude"` (agentower.tsx:313), so a "shell"
// pane should produce the same empty-list UI as S0. Also double-checks that
// the garbage pane's prompt never leaks into the capture.
test("S1: empty list (agent filter excludes non-claude)", async () => {
  await setupServer();
  try {
    await createClaudePane({ agent: "shell", prompt: "garbage-pane" });
    const agentower = await spawnAgentower();
    const out = await captureOutput(agentower);
    assertStringIncludes(out, "No agents");
    assertFalse(
      out.includes("garbage-pane"),
      `shell pane leaked into Agentower output:\n${out}`,
    );
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S6: When @pane_current_tool is empty but @pane_last_tool is set, row 2
// should render the bare tool name (gray color distinguishes past from
// current; the prior `last: ` prefix was removed). Primary fallback against
// the "empty row 2 after PostToolUse" failure mode.
test("S6: last-tool fallback renders bare tool name (no `last: ` prefix)", async () => {
  await setupServer();
  try {
    await createClaudePane({
      status: "idle",
      prompt: "row-last-tool",
      lastTool: "Edit",
    });
    const agentower = await spawnAgentower();
    const out = await captureOutput(agentower);
    assertStringIncludes(out, "Edit");
    assertFalse(
      out.includes("last: "),
      `removed prefix 'last: ' leaked into render:\n${out}`,
    );
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S7: @pane_last_edit_file holds a raw file path; Agentower applies basename
// at render time. Verify the directory components are stripped.
test("S7: last-edit-file renders basename only", async () => {
  await setupServer();
  try {
    await createClaudePane({
      status: "idle",
      prompt: "row-basename",
      lastTool: "Edit",
      lastEditFile:
        "/Users/alice/dotfiles/home/programs/tmux/agentower/agentower.tsx",
    });
    const agentower = await spawnAgentower();
    const out = await captureOutput(agentower);
    assertStringIncludes(out, "agentower.tsx");
    assertFalse(
      out.includes("/Users/alice"),
      `basename failed — raw path leaked into row 2:\n${out}`,
    );
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S8: readTaskProgress enumerates ~/.claude/tasks/<sessionId>/*.json.
// HOME is a copy of the checked-in fixture: Agentower writes its PR cache
// under ~/.cache, which must not land in the tracked directory.
test("S8: task progress 2/3 from tasks dir", async () => {
  const originalHome = process.env.HOME;
  const fixtureHome = join(import.meta.dirname, "fixtures/task-progress-home");
  const tempHome = await mkdtemp("/tmp/agentower-e2e-home-");
  await copyDirRecursive(`${fixtureHome}/.claude`, `${tempHome}/.claude`);
  const cacheDir = process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH ??
    (originalHome ? `${originalHome}/Library/Caches/bun/@t@` : undefined);
  const env: Record<string, string> = { HOME: tempHome };
  if (cacheDir !== undefined) env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = cacheDir;
  await setupServer();
  try {
    await createClaudePane({
      status: "idle",
      prompt: "row-progress",
      lastTool: "Read",
      sessionId: "sess-A",
    });
    const agentower = await spawnAgentower({ env });
    const out = await waitFor(agentower, (o) => o.includes("2/3"));
    assertStringIncludes(out, "2/3");
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
    await rm(tempHome, { recursive: true, force: true });
  }
});

// S9: an idle pane's elapsed time, last on the preview's bottom edge, counts
// from its last activity. Using a fixed timestamp 42s in the past keeps the
// assertion deterministic without depending on precise scheduling.
test("S9: idle pane shows time since last activity on the preview edge", async () => {
  await setupServer();
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    await createClaudePane({
      status: "idle",
      prompt: "row-idle",
      lastTool: "Bash",
      lastActivityAtSec: nowSec - 42,
    });
    const agentower = await spawnAgentower();
    const out = await captureOutput(agentower);
    // Allow ±1s jitter from render timing (42s → 42 or 43).
    const matched = / 4[23]s ─╯/.test(out);
    assertEquals(
      matched,
      true,
      `preview edge did not render the idle duration:\n${out}`,
    );
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S10: Under a narrow list width, low-priority row-2 segments drop first.
// cols 40 gives listWidth 40 and a row-2 segment budget of 18 once the fixed
// right block is reserved: the tool segment (14 cells) fits, the file segment
// behind it does not.
test("S10: narrow width drops low-priority segments first", async () => {
  await setupServer({ cols: 40, rows: 20 });
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    await createClaudePane({
      status: "idle",
      prompt: "promptxxxxxxxxxxxxxxxx",
      lastTool: "MultiEditXYZ",
      lastEditFile: "/a/b/c/verylongfilename-for-overflow.tsx",
      lastActivityAtSec: nowSec - 42,
    });
    const agentower = await spawnAgentower();
    const out = await captureOutput(agentower);
    // Highest-priority (tool-slot, bare tool name — prefix removed) must remain.
    assertStringIncludes(out, "MultiEditXYZ");
    assertFalse(
      out.includes("last: "),
      `removed prefix 'last: ' leaked into render:\n${out}`,
    );
    // The lower-priority file segment should have been dropped.
    assertFalse(
      out.includes("verylongfilename"),
      `narrow width did not drop the file segment:\n${out}`,
    );
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S11: Regression for the self-exclusion bug. Before the fix, fetchPanes
// excluded any row whose paneId matched the originating-pane env var, which
// caused the pane that launched prefix+e to silently drop out of the list.
// spawnAgentower({ selfPane }) injects AGENTOWER_FROM_PANE=<claude-pane-id> into
// Agentower's child env via `tmux new-window -e`, reproducing the interactive
// key-binding path (where tmux.conf's `bind-key e` writes the same env name to
// session env via `set-environment` before `display-popup`).
test("S11: self-launching Claude pane remains visible", async () => {
  await setupServer();
  try {
    const paneA = await createClaudePane({
      status: "running",
      prompt: "row-self-A",
    });
    await createClaudePane({ status: "running", prompt: "row-B" });
    await createClaudePane({ status: "running", prompt: "row-C" });
    await createClaudePane({ status: "running", prompt: "row-D" });
    const agentower = await spawnAgentower({ selfPane: paneA });
    const out = await captureOutput(agentower);
    assertStringIncludes(out, "row-self-A");
    assertStringIncludes(out, "row-B");
    assertStringIncludes(out, "row-C");
    assertStringIncludes(out, "row-D");
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S12: navigation wraps at boundaries. agentower.tsx:607-616 wraps Up at the
// first row to the last, and Down at the last row to the first. Verify both
// directions within a single 2-pane scenario to keep the suite short.
test("S12: navigation wraps at boundaries", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running", prompt: "row-a-xxx" });
    await createClaudePane({ status: "running", prompt: "row-b-yyy" });
    const agentower = await spawnAgentower();

    // Initial selection is the first row (row-a). Press Up → should wrap
    // to the last row (row-b).
    await waitFor(agentower, selectedIncludes("row-a-xxx"));
    await sendKey(agentower, "Up");
    await waitFor(agentower, selectedIncludes("row-b-yyy"));

    // Now on the last row. Press Down → should wrap back to the first.
    await sendKey(agentower, "Down");
    await waitFor(agentower, selectedIncludes("row-a-xxx"));

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S13: row-2 segments are prefixed with Nerd Font icons (fit)", async () => {
  await setupServer({ cols: 100, rows: 20 });
  // Outside any repository: in the checkout, a long worktree or branch name
  // takes the row-2 room the file segment needs.
  const root = await mkdtemp("/tmp/agentower-s13-");
  try {
    await createClaudePane({
      status: "running",
      prompt: "row-icons",
      currentTool: "Edit",
      lastEditFile: "/a/b/icon-test.ts",
      subagents: "Explore:x1",
      cwd: root,
    });
    const agentower = await spawnAgentower();
    const out = await captureOutput(agentower);
    // tool icon (nf-md-cog) — prefixed to currentTool segment
    assertStringIncludes(out, "󰒓");
    // tree icon (nf-md-graph-outline) — prefixed to subagents segment
    assertStringIncludes(out, "󱙺");
    // file icon (nf-md-file-document-outline) — prefixed to lastEditFile segment
    assertStringIncludes(out, "󰈔");
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
    await rm(root, { recursive: true }).catch(() => {});
  }
});

// S14: Priority drop symmetry. S10 covers text-level drop (tool survives, file
// dropped). S14 covers the same scenario at the icon layer — the tool icon
// must remain visible while the file icon must NOT leak into the render. Guards
// against regressions where icons are emitted outside the budget-drop path.
test("S14: narrow width drops low-priority icon along with its segment", async () => {
  await setupServer({ cols: 40, rows: 20 });
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    await createClaudePane({
      status: "idle",
      prompt: "promptxxxxxxxxxxxxxxxx",
      lastTool: "MultiEditXYZ",
      lastEditFile: "/a/b/c/verylongfilename-for-overflow.tsx",
      lastActivityAtSec: nowSec - 42,
    });
    const agentower = await spawnAgentower();
    const out = await captureOutput(agentower);
    // Highest-priority tool segment (and its icon) must survive the budget drop.
    assertStringIncludes(out, "󰒓");
    // The lower-priority file icon must drop together with its segment.
    // Asserting the icon (not the file name) is the guarantee S14 adds on top
    // of S10.
    assertFalse(
      out.includes("󰈔"),
      `narrow width did not drop file icon with its segment:\n${out}`,
    );
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S15: regression — the top-priority tool segment must not be Ink-hard-clipped
// when the Row 2 line would overflow listWidth. Previously agentower.tsx used
// `listWidth - 2 - 2` for budget, ignoring row.target's actual width. Under a
// narrow listWidth and a long tool name, the line overflowed by 1–2 cells and
// Ink silently clipped the tail (symptom: "Bash" → "Bas"). The fix reserves
// row.target.length in the budget AND pre-truncates the top segment at a code
// point boundary, so the rendered output never contains a half-surrogate or a
// mid-word Ink clip artifact.
test("S15: long tool name is code-point-safe truncated without Ink hard-clip", async () => {
  // cols=40 → listWidth=40, budget = 40 - 2 - 20 (right block) = 18.
  // Tool name chosen to exceed the new budget so the truncate guard fires,
  // which is exactly the condition that used to leak through to Ink.
  await setupServer({ cols: 40, rows: 20 });
  try {
    await createClaudePane({
      status: "running",
      prompt: "tool-truncation-regression",
      currentTool: "BashToolXYZWriteTailChunkABCDEF",
    });
    const agentower = await spawnAgentower();
    const out = await captureOutput(agentower);
    // The prefix of the tool name must remain visible — the guard drops the
    // tail, never the head.
    assertStringIncludes(out, "BashToolXYZ");
    // Icon is a single supplementary-plane codepoint — it must not be split
    // by the truncate guard (Array.from iterates by code point).
    assertStringIncludes(out, "󰒓");
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S16: regression — when a Row-2 segment has room to spare, its tail must not
// be silently clipped by Ink. Ink 5.2.1 in flex-row layout eats 1 cell from
// the first <Text> whose content is "<supplementary-plane icon> <ASCII body>"
// whenever a sibling <Text> follows (reproduced with ink_repro*.tsx, observed
// as "TaskOutput" → "TaskOutpu" in the live Agentower). The fix emits icon and
// body as two sibling <Text> nodes; this scenario pins the fix by asserting
// the full "TaskOutput" literal survives even when both tool and file
// segments coexist with plenty of listWidth slack.
test("S16: tool segment with icon + sibling file segment renders full tool name", async () => {
  // cols=120 → stacked, listWidth=120. tool seg (12 cells) + " · " (3) + file
  // seg (24 cells) = 39 cells; budget = 120 - 2 - 20 (right block) = 98. No
  // truncation path is expected to fire — pure layout regression check.
  await setupServer({ cols: 120, rows: 20 });
  try {
    await createClaudePane({
      status: "running",
      prompt: "taskoutput-sibling-regression",
      currentTool: "TaskOutput",
      lastEditFile: "/a/b/TemplateItemsEditor.ts",
    });
    const agentower = await spawnAgentower();
    const out = await captureOutput(agentower);
    // Full tool name must survive. The bug surfaced as the literal
    // "TaskOutpu" (missing final "t") preceding a non-"t" character such as
    // a space or separator.
    assertStringIncludes(out, "TaskOutput");
    assertFalse(
      /TaskOutpu[^t]/.test(out),
      `"TaskOutput" was clipped to "TaskOutpu":\n${out}`,
    );
    // Both Nerd Font icons must remain — the fix must not drop the icon
    // while extracting it into a sibling Text node.
    assertStringIncludes(out, "󰒓");
    assertStringIncludes(out, "󰈔");
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S17: a pane whose @pane_agent is still "claude" but whose foreground
// process has fallen back to the login shell (cc exited without firing
// SessionEnd — the stale-pane bug from .wadackel/picker-stale-pane-bug.md)
// must be filtered out by Agentower. Reproduced via liveCommand: false, which
// skips the compiled `.claude-wrapped` stub so pane_current_command defaults
// to the window's `zsh`.
test("S17: stale claude pane (currentCommand=zsh) is filtered out", async () => {
  await setupServer();
  try {
    await createClaudePane({
      status: "running",
      prompt: "alive-marker-ZZZ",
    });
    await createClaudePane({
      status: "idle",
      prompt: "stale-marker-QQQ",
      liveCommand: false,
    });
    const agentower = await spawnAgentower();
    const out = await captureOutput(agentower);
    assertStringIncludes(out, "alive-marker-ZZZ");
    assertFalse(
      out.includes("stale-marker-QQQ"),
      `stale pane appeared in Agentower:\n${out}`,
    );
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S18: Fresh-session pane with no tool / subagent / edit / task / idle
// activity produces an empty Row 2 segs array; agentower.tsx renders
// `(no activity)` gray instead of collapsing to an indent-only blank line.
test("S18: empty row-2 renders (no activity) placeholder", async () => {
  await setupServer();
  try {
    await createClaudePane({
      status: "running",
      prompt: "fresh-session-marker",
    });
    const agentower = await spawnAgentower();
    const out = await captureOutput(agentower);
    assertStringIncludes(out, "(no activity)");
    // None of the row-2 segment icons may render when segs is empty, and a
    // pane without contextUsedPct must not draw the gauge. The positive
    // threshold-color path for the gauge is covered by S19.
    // ROW2_ICONS = tool 󰒓 / tree 󱙺 / file 󰈔 / progress 󰄱; gauge ━ / ─.
    // The preview card to the right draws its own "─" border, so only the list
    // column is checked.
    const list = out.split("\n").map((l) => l.split(/[│╭╰]/)[0]).join("\n");
    for (const icon of ["󰒓", "󱙺", "󰈔", "󰄱", "━", "─"]) {
      assertFalse(
        list.includes(icon),
        `row-2 icon ${icon} leaked into empty-state render:\n${out}`,
      );
    }
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S19: @pane_context_used_pct renders in row 2's fixed right block as
// "<gauge> NN%" with threshold-based color. Values <50 green (ok), 50–74
// yellow (warn), ≥75 red (err). The percentages share one column down the
// list, and a pane without the option set draws neither gauge nor percent.
test("S19: context gauge sits in a fixed right column (gauge + percent + color)", async () => {
  await setupServer({ cols: 130, rows: 20 });
  try {
    const paneGreen = await createClaudePane({
      status: "running",
      prompt: "row-green",
    });
    const paneRed = await createClaudePane({
      status: "running",
      prompt: "row-red",
    });
    await createClaudePane({
      status: "running",
      prompt: "row-notoken",
    });
    // Set context-used pane option directly (no createClaudePane knob — Rule
    // of Three: promote to harness param only when a second test needs it).
    await tmux(["set", "-p", "-t", paneGreen, "@pane_context_used_pct", "23"]);
    await tmux(["set", "-p", "-t", paneRed, "@pane_context_used_pct", "80"]);

    const agentower = await spawnAgentower();

    // 1. Text assertions — both percentages present.
    const out = await waitFor(
      agentower,
      (o) => o.includes("23%") && o.includes("80%"),
    );
    assertStringIncludes(out, "23%");
    assertStringIncludes(out, "80%");

    // 2. Gauge + alignment — both rows draw the heavy-line fill, and the
    // percent signs land in the same cell column.
    const lines = out.split("\n");
    const pctLine = (n: string) => lines.find((l) => l.includes(n)) ?? "";
    for (const n of ["23%", "80%"]) {
      assertStringIncludes(pctLine(n), "━", `no gauge beside ${n}:\n${out}`);
    }
    assertEquals(
      stringCells(pctLine("23%").split("23%")[0]),
      stringCells(pctLine("80%").split("80%")[0]),
      `23% and 80% are not in one column:\n${out}`,
    );

    // 3. No-token row must not render the gauge. Locate row 1 by its prompt
    // marker; the gauge and percent live on the row below it.
    const notokenLine = out.split("\n").find((l) => l.includes("row-notoken"));
    assertEquals(
      typeof notokenLine,
      "string",
      `row-notoken line not found:\n${out}`,
    );
    const notokenRow2 = lines[lines.indexOf(notokenLine!) + 1] ?? "";
    assertFalse(
      notokenRow2.includes("━") || notokenRow2.includes("─"),
      `gauge leaked onto pane without contextUsedPct:\n${notokenRow2}`,
    );
    assertFalse(
      notokenRow2.includes("%"),
      `percent leaked onto pane without contextUsedPct:\n${notokenRow2}`,
    );

    // 4. Color assertion — capture raw (ANSI-preserving) and confirm the
    // SGR foreground near 23% differs from the one near 80%. This is a
    // structural distinctness check, not a hex match, since tmux's
    // 256-color approximation is environment-dependent.
    const raw = await tmux(["capture-pane", "-p", "-e", "-t", agentower]);
    // Extract the SGR foreground sequence immediately preceding each percent.
    // Format: ESC [ 38 ; (5;N | 2;R;G;B) m
    const sgrBefore = (needle: string): string | null => {
      const idx = raw.indexOf(needle);
      if (idx < 0) return null;
      const prefix = raw.slice(Math.max(0, idx - 40), idx);
      const m = prefix.match(/\x1b\[38;(?:5;\d+|2;\d+;\d+;\d+)m(?=[^\x1b]*$)/);
      return m ? m[0] : null;
    };
    const sgrGreen = sgrBefore("23%");
    const sgrRed = sgrBefore("80%");
    assertEquals(
      sgrGreen !== null,
      true,
      `no SGR foreground found before 23% (raw includes escapes: ${
        /\x1b/.test(raw)
      })`,
    );
    assertEquals(
      sgrRed !== null,
      true,
      `no SGR foreground found before 80% (raw includes escapes: ${
        /\x1b/.test(raw)
      })`,
    );
    assertFalse(
      sgrGreen === sgrRed,
      `23% and 80% rendered with the same color SGR (${sgrGreen}); ` +
        `threshold mapping ok→err is not being applied.`,
    );

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S20: launching pane is initially selected when present in list.
// tmux.conf's `bind-key e` writes the originating pane id into the session
// environment as `AGENTOWER_FROM_PANE` via `set-environment` immediately
// before `display-popup` runs; the popup inherits the session env at spawn
// so agentower.tsx main() can resolve initialSelectedPaneId from it. Reserved
// TMUX_PANE cannot be reused (tmux clobbers it for the spawned process).
// The harness reproduces the same env-name contract by passing
// `-e AGENTOWER_FROM_PANE=<pane-id>` to `tmux new-window` in spawnAgentower()
// (literal value injection — no tmux format expansion involved on this path).
// Three sub-cases cover the resolution ternary's three branches.
//
// S20 ordering note: pa/pb/pc are created sequentially via createClaudePane →
// tmux assigns ascending window indices → list-panes -a returns them in
// creation order, so pc is reliably NOT rows[0]. Sub-case B's discriminative
// power depends on this — if fetchPanes ever sorts rows, this test must be
// updated to pick a paneId that is provably not rows[0].
test("S20: launching pane is initially selected when present in list", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running", prompt: "row-A" });
    await createClaudePane({ status: "running", prompt: "row-B" });
    const pc = await createClaudePane({ status: "running", prompt: "row-C" });

    // Sub-case A (baseline / fromPane unset): no selfPane → first row.
    let agentower = await spawnAgentower();
    await waitFor(agentower, selectedIncludes("row-A"));
    await sendKey(agentower, "Escape");
    await waitForExit();

    // Sub-case B (hit / fromPane in rows): selfPane=pc → row-C.
    agentower = await spawnAgentower({ selfPane: pc });
    await waitFor(agentower, selectedIncludes("row-C"));
    await sendKey(agentower, "Escape");
    await waitForExit();

    // Sub-case C (miss / fromPane stale): selfPane points at a non-existent
    // pane id, exercising the resolution ternary's `rows.some(...)` guard.
    // Falls back to first row.
    agentower = await spawnAgentower({ selfPane: "%999" });
    await waitFor(agentower, selectedIncludes("row-A"));
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S21: tmux.conf bind-key e writes the source pane id to session env BEFORE
// display-popup. Static assertion against the conf text — not a runtime test.
//
// The two regressions this catches:
//   (1) `display-popup -e "AGENTOWER_FROM_PANE=#{pane_id}"` form (the original
//       buggy shape). `#{pane_id}` in the `-e` flag is expanded at run-shell
//       parse time against a stale context (observed off-by-one against the
//       prior invocation's source pane in 12/12 diagnostic samples; see plan
//       20260429T1822-picker-cursor-from-pane-fix).
//   (2) Pre-capture via `set-option -g @cc-picker-source "#{pane_id}"` followed
//       by `-e "AGENTOWER_FROM_PANE=#{@cc-picker-source}"`. tmux expands the
//       `-e` value at parse time, BEFORE the preceding set-option executes,
//       so `-e` reads the option's PRIOR value — same off-by-one symptom
//       (verified with diagnostic instrumentation during plan execution).
//
// Required pattern:
//   `set-environment -t "#{session_name}" AGENTOWER_FROM_PANE "#{pane_id}"`
//   runs before display-popup; the popup inherits session env at spawn.
//   display-popup MUST NOT carry an explicit `-e AGENTOWER_FROM_PANE=...` flag
//   (that would re-introduce stale parse-time expansion).
//
// The runtime assertion (popup actually opens with the right pane highlighted)
// stays a manual user check — that is the second tier of the two-stage
// verification (conf-shape + runtime).
test("S21: tmux.conf bind-key e uses source-pane capture pattern", async () => {
  const confPath = join(import.meta.dirname, "../config/tmux.conf");
  const conf = await readFile(confPath, "utf8");

  const bindLines = conf
    .split("\n")
    .filter((line) => /^\s*bind-key\s+e\s/.test(line));
  assertEquals(
    bindLines.length,
    1,
    `expected exactly one 'bind-key e ...' line in tmux.conf, got ${bindLines.length}`,
  );
  const bind = bindLines[0];

  // Diagnostic instrumentation must not leak into committed conf.
  assertFalse(
    /@cc-picker-debug|cc-picker-debug\.log/.test(bind),
    `diagnostic instrumentation residue in bind-key e: ${bind}`,
  );

  // Required: set-environment writes the source pane id to session env. Capture
  // its index so we can assert it appears BEFORE display-popup (order matters —
  // the popup must inherit the value at spawn).
  const setEnvRe =
    /set-environment\s+-t\s+"#\{session_name\}"\s+AGENTOWER_FROM_PANE\s+"#\{pane_id\}"/;
  const setEnvMatch = setEnvRe.exec(bind);
  const popupRe = /display-popup\b/;
  const popupMatch = popupRe.exec(bind);
  if (!setEnvMatch || !popupMatch) {
    throw new Error(
      `bind-key e must contain both set-environment (AGENTOWER_FROM_PANE = ` +
        `#{pane_id}) and display-popup. Line: ${bind}`,
    );
  }
  if (setEnvMatch.index >= popupMatch.index) {
    throw new Error(
      `set-environment must come BEFORE display-popup so the popup inherits ` +
        `the session env at spawn. Found set-environment@${setEnvMatch.index}, ` +
        `display-popup@${popupMatch.index}. Line: ${bind}`,
    );
  }
  // The pressing client rides the same transport: the popup's jump names it
  // with -c (S128).
  const clientEnvMatch =
    /set-environment\s+-t\s+"#\{session_name\}"\s+AGENTOWER_FROM_CLIENT\s+"#\{client_tty\}"/
      .exec(bind);
  if (!clientEnvMatch || clientEnvMatch.index >= popupMatch.index) {
    throw new Error(
      `bind-key e must set AGENTOWER_FROM_CLIENT to #{client_tty} before ` +
        `display-popup. Line: ${bind}`,
    );
  }

  // Forbidden: any `-e AGENTOWER_FROM_PANE=...` flag on display-popup, regardless
  // of quoting (no quotes / single quotes / double quotes). All forms reintroduce
  // the parse-time stale-expansion bug — direct `-e "VAR=#{pane_id}"`, the
  // set-option/#{@option} pre-capture variant, etc.
  const hasForbiddenE = /-e\s+["']?AGENTOWER_FROM_PANE=/.test(bind);
  if (hasForbiddenE) {
    throw new Error(
      `display-popup MUST NOT carry a '-e AGENTOWER_FROM_PANE=...' flag (any ` +
        `quoting form). The session-env transport is the only safe path. ` +
        `Line: ${bind}`,
    );
  }
});

// S22: pressing `w` inside Agentower toggles a wait/idle filter. Round-trip
// the toggle in a single fixture (filter ON → only waiting/idle remain + pill
// shown → filter OFF → all four statuses back, pill gone). The pill body text
// `wait/idle` is asserted to confirm the hint-bar pill renders; the
// powerline endcap glyphs (U+E0B6 / U+E0B4) are not asserted directly because
// terminal capture of PUA code points is rendering-dependent. The dynamic
// `w  clear` / `w  filter` hint is exercised indirectly by toggling twice.
//
// Note: status row text uses `wait`/`idle` without the `/` separator, so
// `wait/idle` substring matching is unambiguously the hint-bar pill.

test("S22: w toggles wait/idle filter (round-trip)", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running" });
    await createClaudePane({ status: "waiting" });
    await createClaudePane({ status: "idle" });
    await createClaudePane({ status: "error" });

    const agentower = await spawnAgentower();
    const initial = await captureOutput(agentower);
    assertEquals(listStatuses(initial), ["run", "wait", "idle", "err"]);
    assertFalse(
      initial.includes("wait/idle"),
      `pill unexpectedly present before pressing w:\n${initial}`,
    );

    // First `w` press: filter ON. Wait until the pill text appears so we know
    // the re-render landed before sampling the status texts.
    await sendKey(agentower, "w");
    const filtered = await waitFor(agentower, (o) => o.includes("wait/idle"));
    assertEquals(
      listStatuses(filtered),
      ["wait", "idle"],
      `filter let other statuses through:\n${filtered}`,
    );

    // Second `w` press: filter OFF. Wait until the pill disappears.
    await sendKey(agentower, "w");
    const restored = await waitFor(agentower, (o) => !o.includes("wait/idle"));
    assertEquals(listStatuses(restored), ["run", "wait", "idle", "err"]);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S22b: a user label marks an agent as spoken for, so `w` leaves labeled
// waiting/idle rows out. Labeled rows draw the label instead of the status, so
// they are found by the label text.
test("S22b: w leaves labeled waiting and idle agents out", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "waiting", prompt: "free-wait" });
    await createClaudePane({ status: "waiting", userLabel: "parked" });
    await createClaudePane({ status: "idle", userLabel: "pending" });
    await createClaudePane({ status: "running" });

    const agentower = await spawnAgentower();
    const initial = await captureOutput(agentower);
    assertStringIncludes(initial, "parked");
    assertStringIncludes(initial, "pending");

    await sendKey(agentower, "w");
    const filtered = await waitFor(agentower, (o) => o.includes("wait/idle"));
    assertEquals(listStatuses(filtered), ["wait"]);
    assertStringIncludes(filtered, "free-wait");
    for (const label of ["parked", "pending"]) {
      assertFalse(
        filtered.includes(label),
        `labeled row '${label}' survived the filter:\n${filtered}`,
      );
    }

    await sendKey(agentower, "w");
    const restored = await waitFor(agentower, (o) => !o.includes("wait/idle"));
    assertEquals(listStatuses(restored), ["run", "wait"]);
    assertStringIncludes(restored, "parked");
    assertStringIncludes(restored, "pending");

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S22c: labeling inside the filter must not hide the row at once, or a second
// `m` lands on the neighbour the selection moved to. The row stays until the
// next `w`, and the filter after that leaves it out like any labeled row.
test("S22c: a row labeled under the filter stays until the next w", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "waiting", prompt: "tri-a" });
    await createClaudePane({ status: "waiting", prompt: "tri-b" });

    const agentower = await spawnAgentower();
    await waitFor(agentower, (o) => o.includes("tri-a") && o.includes("tri-b"));
    await sendKey(agentower, "w");
    const filtered = await waitFor(agentower, (o) => o.includes("wait/idle"));
    const labeled = selectedLine(filtered).includes("tri-a")
      ? "tri-a"
      : "tri-b";
    const other = labeled === "tri-a" ? "tri-b" : "tri-a";

    await sendKey(agentower, "m");
    await waitFor(agentower, selectedIncludes("review"), 4000);
    await sendKey(agentower, "m");
    const twice = await waitFor(agentower, selectedIncludes("parked"), 4000);
    assertStringIncludes(selectedLine(twice), labeled);
    assertStringIncludes(twice, other);
    assertFalse(
      listCards(twice).some((c) => c.row1.includes(" review ")),
      `the second m labeled the neighbouring row:\n${twice}`,
    );

    await sendKey(agentower, "w");
    await waitFor(agentower, (o) => !o.includes("wait/idle"));
    await sendKey(agentower, "w");
    const again = await waitFor(
      agentower,
      (o) => o.includes("wait/idle") && !o.includes(labeled),
    );
    assertStringIncludes(again, other);
    assertEquals(listStatuses(again), ["wait"]);
    assertFalse(again.includes("parked"), `labeled row came back:\n${again}`);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S23: filter applied with no waiting/idle panes shows a dedicated empty-state
// message and `useInput` remains live so a second `w` press clears the filter.
// The empty-state branch returns a 2-line <Box> rather than the full layout, so
// this test guards against accidentally killing keyboard input in that branch.
test(
  "S23: filter with zero matches shows hint and stays interactive",
  async () => {
    await setupServer();
    try {
      await createClaudePane({ status: "running" });

      const agentower = await spawnAgentower();
      const initial = await captureOutput(agentower);
      assertStringIncludes(initial, "run");

      await sendKey(agentower, "w");
      const empty = await waitFor(
        agentower,
        (o) => o.includes("No unlabeled agents waiting or idle"),
      );
      assertStringIncludes(empty, "1 agent is hidden by the filter");
      assertStringIncludes(empty, " clear");

      // useInput must still be wired up in the empty-state branch — pressing
      // `w` again should clear the filter and bring the running row back.
      // Wait for the empty-state message to actually disappear (not for `run`
      // to appear, which can match unrelated text in the tmux window chrome).
      await sendKey(agentower, "w");
      const restored = await waitFor(
        agentower,
        (o) => !o.includes("No unlabeled agents waiting or idle"),
      );
      assertStringIncludes(restored, "run");
      assertFalse(
        restored.includes("No unlabeled agents waiting or idle"),
        `empty-state message persisted after clearing filter:\n${restored}`,
      );

      await sendKey(agentower, "Escape");
      await waitForExit();
    } finally {
      await teardown();
    }
  },
);

// S24: opencode pane is included in Agentower output. fetchPanes filter
// accepts `agent === "claude" || agent === "opencode"` AND
// isLivePaneCommand(agent, currentCommand) — opencode panes spawn under the
// `.opencode-wrapp` stub so liveCommand=true selects the right binary.
test("S24: opencode pane visible in Agentower", async () => {
  await setupServer();
  try {
    await createClaudePane({
      agent: "opencode",
      status: "running",
      prompt: "opencode-marker-S24",
    });
    const agentower = await spawnAgentower();
    const out = await captureOutput(agentower);
    assertStringIncludes(out, "opencode-marker-S24");
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S25: claude+opencode mixed list renders both with agent column", async () => {
  await setupServer();
  try {
    await createClaudePane({
      agent: "claude",
      status: "running",
      prompt: "claude-marker-S25",
    });
    await createClaudePane({
      agent: "opencode",
      status: "running",
      prompt: "opencode-marker-S25",
    });
    const agentower = await spawnAgentower();
    const out = await captureOutput(agentower);
    assertStringIncludes(out, "claude-marker-S25");
    assertStringIncludes(out, "opencode-marker-S25");
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S26: stale opencode pane (no live `.opencode-wrapp` process — fallback to
// the login shell zsh) must be filtered out, mirroring S17 for opencode.
test("S26: stale opencode pane (currentCommand=zsh) is filtered out", async () => {
  await setupServer();
  try {
    await createClaudePane({
      agent: "opencode",
      status: "running",
      prompt: "alive-oc-marker-S26",
    });
    await createClaudePane({
      agent: "opencode",
      status: "idle",
      prompt: "stale-oc-marker-S26",
      liveCommand: false,
    });
    const agentower = await spawnAgentower();
    const out = await captureOutput(agentower);
    assertStringIncludes(out, "alive-oc-marker-S26");
    assertFalse(
      out.includes("stale-oc-marker-S26"),
      `stale opencode pane appeared in Agentower:\n${out}`,
    );
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S27: codex pane is included in Agentower output. Codex panes spawn under
// the `.codex-wrapped` stub so liveCommand=true selects the right binary.
test("S27: codex pane visible in Agentower", async () => {
  await setupServer();
  try {
    await createClaudePane({
      agent: "codex",
      status: "running",
      prompt: "codex-marker-S27",
    });
    const agentower = await spawnAgentower();
    const out = await captureOutput(agentower);
    assertStringIncludes(out, "codex-marker-S27");
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S27b: agy pane visible in Agentower, its exited pane dropped", async () => {
  await setupServer();
  try {
    await createClaudePane({
      agent: "agy",
      status: "running",
      prompt: "agy-marker-S27b",
    });
    await createClaudePane({
      agent: "agy",
      status: "idle",
      prompt: "stale-agy-marker-S27b",
      liveCommand: false,
    });
    const agentower = await spawnAgentower();
    const out = await captureOutput(agentower);
    assertStringIncludes(out, "agy-marker-S27b");
    assertFalse(
      out.includes("stale-agy-marker-S27b"),
      `exited agy pane appeared in Agentower:\n${out}`,
    );
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S28: claude+opencode+codex mixed list renders all agent columns", async () => {
  await setupServer();
  try {
    await createClaudePane({
      agent: "claude",
      status: "running",
      prompt: "claude-marker-S28",
    });
    await createClaudePane({
      agent: "opencode",
      status: "running",
      prompt: "opencode-marker-S28",
    });
    await createClaudePane({
      agent: "codex",
      status: "running",
      prompt: "codex-marker-S28",
    });
    const agentower = await spawnAgentower();
    const out = await captureOutput(agentower);
    assertStringIncludes(out, "claude-marker-S28");
    assertStringIncludes(out, "opencode-marker-S28");
    assertStringIncludes(out, "codex-marker-S28");
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S29: stale codex pane (no live `.codex-wrapped` process — fallback to the
// login shell zsh) must be filtered out, mirroring S17/S26.
test("S29: stale codex pane (currentCommand=zsh) is filtered out", async () => {
  await setupServer();
  try {
    await createClaudePane({
      agent: "codex",
      status: "running",
      prompt: "alive-codex-marker-S29",
    });
    await createClaudePane({
      agent: "codex",
      status: "idle",
      prompt: "stale-codex-marker-S29",
      liveCommand: false,
    });
    const agentower = await spawnAgentower();
    const out = await captureOutput(agentower);
    assertStringIncludes(out, "alive-codex-marker-S29");
    assertFalse(
      out.includes("stale-codex-marker-S29"),
      `stale codex pane appeared in Agentower:\n${out}`,
    );
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S30: Agentower layout follows tmux resize-window. Agentower reads stdout.columns
// once at render and previously did not re-render on terminal resize. The
// resize-tracking useEffect subscribes to stdout 'resize' so the layout
// (listWidth / previewWidth / bodyHeight / hint bar width) updates live.
//
// Signal: the key-hint bar is 74 cells and spans the list column; one
// narrower is drawn compact, which reads "n wait" for "next wait", so
// "next wait" is missing at cols 60 (stacked) and shown at cols 150 (list 90).
test("S30: Agentower re-layouts after tmux resize-window", async () => {
  await setupServer({ cols: 60, rows: 20 });
  try {
    await createClaudePane({ status: "waiting", prompt: "row-a" });
    const agentower = await spawnAgentower();

    // Initial narrow render: the compact hint bar.
    const narrowOut = await captureOutput(agentower);
    assertFalse(
      narrowOut.includes("next wait"),
      `unexpected 'next wait' hint at narrow width:\n${narrowOut}`,
    );

    // Widen the tmux window — Agentower must repaint and surface the hint.
    // Target is the same SESSION:WINDOW path that spawnAgentower uses; the
    // harness's SESSION const is "test" and AGENTOWER_WINDOW_NAME is "agentower".
    await tmux(["resize-window", "-t", agentower, "-x", "150", "-y", "30"]);
    await waitFor(agentower, (out) => out.includes("next wait"));

    // Narrow again — Agentower must repaint and hide the hint.
    await tmux(["resize-window", "-t", agentower, "-x", "60", "-y", "20"]);
    await waitFor(agentower, (out) => !out.includes("next wait"));

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S-N1: User-defined label overrides PaneStatus in row-1 display.
// When @pane_user_label is set, Agentower renders the label's text + icon
// instead of the pane's automatic status (run/wait/idle/err).
test("S-N1: userLabel='feedback' renders label text in row-1", async () => {
  await setupServer();
  try {
    await createClaudePane({
      status: "running", // would normally render `run`
      userLabel: "feedback", // takes priority
      prompt: "labeled-row",
    });
    const agentower = await spawnAgentower();
    const out = await captureOutput(agentower);

    // Label text replaces status text.
    assertStringIncludes(out, "feedback");
    // Status text from the underlying PaneStatus is suppressed.
    assertEquals(listCards(out).length, 1, out);
    assertFalse(
      listCards(out).some((c) => c.row1.includes(" run ")),
      `status text 'run' leaked into labeled row:\n${out}`,
    );

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S-N2: m keypress on a row writes @pane_user_label via set-option, and
// the next fetchPanes tick reflects it in the capture. We don't poll
// tmux directly — the on-screen label text is the user-visible contract.
test("S-N2: m keypress cycles userLabel none → review", async () => {
  await setupServer();
  try {
    await createClaudePane({
      status: "running",
      prompt: "cycle-me",
    });
    const agentower = await spawnAgentower();
    // Wait for the initial render so 'm' targets the right row.
    await waitFor(agentower, (out) => out.includes("cycle-me"));

    await sendKey(agentower, "m");
    // The label text appears after the next 1s tick + repaint.
    await waitFor(agentower, selectedIncludes("review"), 4000);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// Left steps the cycle backwards from none, so it wraps to the last label;
// Right then walks forward through none to the first.
test("S-N2b: Left and Right step userLabel through the cycle", async () => {
  await setupServer();
  try {
    await createClaudePane({
      status: "running",
      prompt: "arrow-me",
    });
    const agentower = await spawnAgentower();
    await waitFor(agentower, (out) => out.includes("arrow-me"));

    await sendKey(agentower, "Left");
    await waitFor(agentower, selectedIncludes("pending"), 4000);
    await sendKey(agentower, "Right");
    await waitFor(
      agentower,
      (out) => selectedIncludes("arrow-me")(out) && !out.includes("pending"),
      4000,
    );
    await sendKey(agentower, "Right");
    await waitFor(agentower, selectedIncludes("review"), 4000);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S-N3: mixed labeled/unlabeled rows preserve column alignment", async () => {
  await setupServer();
  const root = await mkdtemp("/tmp/agentower-repos-");
  try {
    await mkdir(`${root}/alpha`);
    await mkdir(`${root}/beta`);
    await createClaudePane({
      status: "running",
      userLabel: "feedback", // 8-char max-width label
      prompt: "labeled-row",
      cwd: `${root}/alpha`,
    });
    await createClaudePane({
      status: "idle", // no label, shows "idle"
      prompt: "plain-row",
      cwd: `${root}/beta`,
    });
    const agentower = await spawnAgentower();
    const out = await captureOutput(agentower);

    // Both label text and status text coexist (label only on first row).
    assertStringIncludes(out, "feedback");
    assertStringIncludes(out, "idle");
    assertStringIncludes(out, "alpha");
    assertStringIncludes(out, "beta");

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
    await rm(root, { recursive: true }).catch(() => {});
  }
});

// S-N4: M keypress clears userLabel back to none. Counterpart to S-N2
// (m cycles forward). Start with userLabel='parked' rendered, then send 'M'
// and assert the label text disappears after the next tick + repaint.
// 'parked' is chosen over 'review' because the Preview header text contains
// the substring 'review' ("P[review]w"), which would make a naive
// includes() assertion trivially true even after the label is cleared.
test("S-N4: M keypress clears userLabel back to none", async () => {
  await setupServer();
  try {
    await createClaudePane({
      status: "running",
      userLabel: "parked",
      prompt: "clear-me",
    });
    const agentower = await spawnAgentower();
    // Confirm the initial label is rendered before sending the reset key.
    await waitFor(agentower, (out) => out.includes("parked"));

    await sendKey(agentower, "M");
    // The label text disappears after the next 1s tick + repaint.
    await waitFor(agentower, (out) => !out.includes("parked"), 4000);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S-N5: A label bound to a closed session does not leak into a new session
// on the same pane. The pane's current @pane_session_id ("sess-new") differs
// from the session the label was attached to (@pane_user_label_session =
// "sess-old"), so parseRow drops the stale label and Agentower renders the
// automatic status instead. This is the core fix: stale labels are gated on
// session identity, not on unreliable close hooks. 'parked' is used for the same
// reason as S-N4 (the Preview header contains the substring 'review').
test("S-N5: stale label from a closed session is not shown after a new session starts", async () => {
  await setupServer();
  try {
    await createClaudePane({
      status: "running", // automatic status that should surface instead
      userLabel: "parked", // left over from the previous (closed) session
      userLabelSession: "sess-old", // session the label was bound to
      sessionId: "sess-new", // the freshly started session on this pane
      prompt: "stale-label-row",
    });
    const agentower = await spawnAgentower();
    await waitFor(agentower, (out) => out.includes("stale-label-row"));

    const out = await captureOutput(agentower);
    // The stale label must not render.
    assertFalse(
      out.includes("parked"),
      `stale label 'parked' leaked despite session change:\n${out}`,
    );
    // The automatic status takes over now that the label is gated out.
    assertStringIncludes(out, "run");

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// --- Usage footer (S31–S35) ---
//
// Fixtures are built at test time with offsets from now, never with committed
// absolute timestamps: a fixed resetsAt written today drifts into the past and
// would silently turn the "normal render" case into the "expired" case with no
// failure to announce it.

interface UsageWindowFixture {
  label: string;
  usedPct: number;
  resetsInSec: number;
}

async function writeUsageFixture(
  agent: UsageAgent,
  windows: UsageWindowFixture[],
  updatedSecAgo = 0,
): Promise<void> {
  const dir = `${await sandboxHomePath()}/.local/state/agent-usage`;
  await mkdir(dir, { recursive: true });
  const now = Math.floor(Date.now() / 1000);
  await writeFile(
    `${dir}/${agent}.json`,
    JSON.stringify({
      agent,
      updatedAt: now - updatedSecAgo,
      windows: windows.map((w) => ({
        label: w.label,
        usedPct: w.usedPct,
        resetsAt: now + w.resetsInSec,
      })),
    }),
  );
}

// Footer rows are the only lines that open with exactly two spaces and an
// agent name: pane row-1 leads with the pointer and a status glyph, row-2 with
// a segment icon, and the preview starts past listWidth. A bare
// includes("claude") would also match a pane summary.
// Usage rows live inside the Usage card under the preview, so each one is the
// text between the card's side borders. Column positions are measured from the
// card's inner left edge.
function footerLines(out: string): string[] {
  return out.split("\n").flatMap((l) => {
    const m = l.match(/│ ((?:claude|codex|agy [a-z]+)\b.*?)\s*│\s*$/);
    return m ? [m[1]] : [];
  });
}

// Measured in cells: an agent name or a time may one day carry a wide glyph.
function columnStart(line: string, label: string): number {
  const at = line.indexOf(label);
  // split()[0] on a missing label returns the whole line, which would let two
  // rows that never carry the label compare equal.
  if (at < 0) throw new Error(`no ${label} column in line: ${line}`);
  return stringCells(line.slice(0, at));
}

test("S31: usage card gives each agent its own row with aligned columns", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running", prompt: "footer-row-xxx" });
    // 1h47m left rounds to 2h, well clear of the 1h30m boundary.
    await writeUsageFixture("claude", [
      { label: "5h", usedPct: 42, resetsInSec: 6450 },
      { label: "7d", usedPct: 13, resetsInSec: 500000 },
    ]);
    await writeUsageFixture("codex", [
      // 3030, not 3000: 50m with 30s of slack before it floors to 49m.
      { label: "5h", usedPct: 7, resetsInSec: 3030 },
      { label: "7d", usedPct: 2, resetsInSec: 400000 },
    ]);
    const agentower = await spawnAgentower();
    const out = await waitFor(agentower, (o) => footerLines(o).length === 2);

    const lines = footerLines(out);
    assertEquals(lines.length, 2);
    assertStringIncludes(lines[0], "claude");
    assertStringIncludes(lines[0], "13% 5h  42%  2h");
    assertStringIncludes(lines[1], "codex");
    assertStringIncludes(lines[1], " 2% 5h   7% 50m");
    // One bar per agent, the 7d window's; the 5h window is numbers only.
    assertStringIncludes(lines[0], "━");
    assertStringIncludes(lines[1], "━");
    assertEquals(columnStart(lines[0], "% 5h"), columnStart(lines[1], "% 5h"));
    // The pane row has to survive the rows the card takes off the preview.
    assertStringIncludes(out, "footer-row-xxx");

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S32: expired window renders -- instead of a percentage", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running", prompt: "expired-xxx" });
    await writeUsageFixture("claude", [
      { label: "5h", usedPct: 42, resetsInSec: -10 },
      { label: "7d", usedPct: 13, resetsInSec: 500000 },
    ]);
    const agentower = await spawnAgentower();
    const out = await waitFor(agentower, (o) => footerLines(o).length === 1);

    const line = footerLines(out)[0];
    assertStringIncludes(line, "--");
    assertStringIncludes(line, "13%");
    // An expired 5h window leaves its time blank; the live 7d keeps its bar.
    assertEquals(line.endsWith("13% 5h   --"), true, line);
    assertStringIncludes(line, "━");

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S129: agy groups get their own rows; an agent whose windows all reset leaves", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running", prompt: "agy-usage-xxx" });
    await writeUsageFixture("claude", [
      { label: "5h", usedPct: 42, resetsInSec: 6450 },
      { label: "7d", usedPct: 13, resetsInSec: 500000 },
    ]);
    // Last used more than a week ago: nothing in it is current.
    await writeUsageFixture("codex", [
      { label: "5h", usedPct: 7, resetsInSec: -700000 },
      { label: "7d", usedPct: 2, resetsInSec: -10 },
    ], 700000);
    await writeUsageFixture("agy-gemini", [
      { label: "5h", usedPct: 3, resetsInSec: 9000 },
      { label: "7d", usedPct: 12, resetsInSec: 300000 },
    ]);
    // A group never used reports the epoch; -1.8e9 s from now is about there.
    await writeUsageFixture("agy-claude", [
      { label: "5h", usedPct: 0, resetsInSec: -1_800_000_000 },
      { label: "7d", usedPct: 0, resetsInSec: -1_800_000_000 },
    ]);
    const agentower = await spawnAgentower();
    const out = await waitFor(agentower, (o) => footerLines(o).length === 2);

    const lines = footerLines(out);
    assertEquals(lines.length, 2);
    assertStringIncludes(lines[0], "claude");
    assertStringIncludes(lines[1], "agy gemini");
    assertStringIncludes(lines[1], "12%");
    assertEquals(columnStart(lines[0], "% 5h"), columnStart(lines[1], "% 5h"));

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S33: no usage files → no usage card, body keeps its rows", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running", prompt: "no-footer-xxx" });
    const agentower = await spawnAgentower();
    const out = await waitFor(agentower, (o) => o.includes("no-footer-xxx"));

    assertEquals(footerLines(out).length, 0);
    // The pane's own row-2 renders below its row-1 rather than being clipped
    // away.
    assertStringIncludes(out, "no-footer-xxx");
    assertStringIncludes(out, "(no activity)");

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S34: a narrow popup cuts the usage rows instead of hiding the card", async () => {
  // 30 columns leave 26 inside the card, under the 32 a row takes with the
  // shortest bar.
  await setupServer({ cols: 30, rows: 30 });
  try {
    await createClaudePane({ status: "running", prompt: "narrow-xxx" });
    await writeUsageFixture("claude", [
      { label: "5h", usedPct: 42, resetsInSec: 6420 },
      { label: "7d", usedPct: 13, resetsInSec: 500000 },
    ]);
    const agentower = await spawnAgentower();
    const out = await waitFor(agentower, (o) => footerLines(o).length === 1);

    const line = footerLines(out)[0];
    assertEquals(line.startsWith("claude ━───  13%"), true, line);
    assertEquals(line.endsWith("…"), true, line);
    // The title lives on the popup border (tmux.conf's `-T`), so Agentower
    // itself must not spend a row on it.
    assertFalse(out.includes("Agentower"), `title row drawn:\n${out}`);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S35: the 152-column popup draws the 7d bar", async () => {
  // cols 150 is the inner width of the narrowest 152-column popup: the preview
  // is 58 wide, 54 inside the card. The old two-bar layout needed 60 there and
  // drew none.
  await setupServer({ cols: 150, rows: 20 });
  try {
    await createClaudePane({ status: "running", prompt: "widest-xxx" });
    // Every window populated and the files a month old: the card shows no age.
    await writeUsageFixture("claude", [
      { label: "5h", usedPct: 100, resetsInSec: 17999 },
      { label: "7d", usedPct: 100, resetsInSec: 500000 },
    ], 29 * 86400);
    await writeUsageFixture("codex", [
      { label: "5h", usedPct: 100, resetsInSec: 17999 },
      { label: "7d", usedPct: 100, resetsInSec: 500000 },
    ], 29 * 86400);
    const agentower = await spawnAgentower();
    const out = await waitFor(agentower, (o) => footerLines(o).length === 2);

    const lines = footerLines(out);
    assertEquals(lines.length, 2);
    assertStringIncludes(lines[0], "━");
    assertStringIncludes(lines[1], "━");
    assertFalse(lines[0].includes("ago"));
    assertEquals(columnStart(lines[0], "% 5h"), columnStart(lines[1], "% 5h"));
    // The pane row survives the rows the card takes.
    assertStringIncludes(out, "widest-xxx");

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S37: an agent missing a window leaves the column blank, not shifted", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running", prompt: "asymmetric-xxx" });
    await writeUsageFixture("claude", [
      { label: "5h", usedPct: 42, resetsInSec: 6450 },
      { label: "7d", usedPct: 13, resetsInSec: 500000 },
    ]);
    // Codex's current upstream shape: primary is the 7d window and secondary
    // is null, so Agentower sees one window where claude has two.
    await writeUsageFixture("codex", [
      { label: "7d", usedPct: 17, resetsInSec: 400000 },
    ]);
    const agentower = await spawnAgentower();
    const out = await waitFor(agentower, (o) => footerLines(o).length === 2);

    const [claude, codex] = footerLines(out);
    assertStringIncludes(claude, "42%");
    // The gap is what makes the missing window legible: codex keeps the 5h
    // tag but no number or time after it.
    assertEquals(codex.endsWith("17% 5h"), true, codex);
    assertEquals(columnStart(claude, "% 5h"), columnStart(codex, "% 5h"));
    assertStringIncludes(out, "asymmetric-xxx");

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// --- Row-2 tool error (S36) ---

// The known clipping condition is a glyph sharing one <Text> with the body that
// follows it; every other call site dodges it by giving the glyph its own <Text>.
// The error mark can do neither — it sits mid-string inside the tool body — so
// the behaviour there is untested by construction. Asserting the text *after*
// the glyph is what makes this a rendering test rather than a restatement of the
// toolSegmentText unit test.
test("S36: row-2 tool error keeps its text after the error mark", async () => {
  await setupServer();
  try {
    await createClaudePane({
      status: "idle",
      prompt: "tool-err-xxx",
      lastTool: "Bash",
      lastToolError: "Exit code 1",
    });
    const agentower = await spawnAgentower();
    const out = await waitFor(agentower, (o) => o.includes("tool-err-xxx"));

    assertStringIncludes(out, "Bash \u{F0156} Exit code 1");

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// Runs git with the user's global and system config shut out, so a hooksPath
// or signing setting on the developer machine cannot leak into the fixture.
async function git(cwd: string, ...args: string[]): Promise<void> {
  const { code, stderr } = await run(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", ...args],
    { cwd, env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } },
  );
  if (code !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  }
}

// S38: the repo column names the repository, not the cwd's basename. A pane in
// a subdirectory of the main checkout shows the repo name, and a pane in a
// linked worktree shows `repo(worktree)`.
test("S38: repo column shows repo(worktree) from git", async () => {
  await setupServer();
  const root = await mkdtemp("/tmp/agentower-git-");
  try {
    await mkdir(`${root}/proj/sub`, { recursive: true });
    await git(`${root}/proj`, "init", "-q", "-b", "main");
    await git(`${root}/proj`, "commit", "-q", "--allow-empty", "-m", "init");
    await git(
      `${root}/proj`,
      "worktree",
      "add",
      "-q",
      "-b",
      "feature",
      `${root}/proj-wt`,
    );

    await createClaudePane({
      status: "idle",
      prompt: "main-row",
      cwd: `${root}/proj/sub`,
    });
    await createClaudePane({
      status: "idle",
      prompt: "wt-row",
      cwd: `${root}/proj-wt`,
    });
    const agentower = await spawnAgentower();
    const out = await waitFor(agentower, (o) => o.includes("proj(proj-wt)"));
    // Only the list column: the preview card beside it shows the full path,
    // which does contain the subdirectory name.
    const lines = out.split("\n").map((l) => l.split(/[│╭╰]/)[0]);
    const mainRow = lines[lines.findIndex((l) => l.includes("main-row")) + 1] ??
      "";
    const wtRow = lines[lines.findIndex((l) => l.includes("wt-row")) + 1] ?? "";

    assertStringIncludes(mainRow, "proj");
    assertFalse(mainRow.includes("sub"), `subdir leaked: ${mainRow}`);
    assertStringIncludes(mainRow, "main");
    assertStringIncludes(wtRow, "proj(proj-wt)");
    assertStringIncludes(wtRow, "feature");

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
    await rm(root, { recursive: true }).catch(() => {});
  }
});

// S39: `n` moves the selection to the next waiting pane, skipping others, and
// wraps past the end of the list.
test("S39: n jumps to the next waiting pane, past a labeled one, and wraps", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running", prompt: "row-run" });
    await createClaudePane({ status: "waiting", prompt: "row-wait-1" });
    await createClaudePane({ status: "idle", prompt: "row-idle" });
    await createClaudePane({
      status: "waiting",
      prompt: "row-wait-parked",
      userLabel: "parked",
    });
    await createClaudePane({ status: "waiting", prompt: "row-wait-2" });
    const agentower = await spawnAgentower();
    assertStringIncludes(
      selectedLine(await captureOutput(agentower)),
      "row-run",
    );

    for (const want of ["row-wait-1", "row-wait-2", "row-wait-1"]) {
      await sendKey(agentower, "n");
      await waitFor(agentower, selectedIncludes(want));
    }

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S40: with no waiting pane, `n` leaves the selection where it is.
test("S40: n without a waiting pane keeps the selection", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running", prompt: "row-first" });
    await createClaudePane({ status: "idle", prompt: "row-second" });
    const agentower = await spawnAgentower();
    await sendKey(agentower, "n");
    // Two ticks for a stray move to land before sampling.
    await new Promise((r) => setTimeout(r, 2200));
    const out = await captureOutput(agentower);
    assertStringIncludes(selectedLine(out), "row-first");

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S41: a list taller than the body scrolls instead of letting Yoga shrink it.
// At 20 panes and the default 50 rows the list gets 47 rows, room for 11
// four-row cards between the two indicator lines; wrapping to the last pane
// scrolls the first nine out of view.
test("S41: 20 panes scroll with the selection and keep rows intact", async () => {
  await setupServer();
  try {
    for (let i = 1; i <= 20; i++) {
      await createClaudePane({
        status: "idle",
        prompt: `row-${String(i).padStart(2, "0")}`,
      });
    }
    const agentower = await spawnAgentower();
    const initial = await captureOutput(agentower);
    assertStringIncludes(initial, "↓ 9 more");
    assertStringIncludes(initial, "row-01");
    assertFalse(initial.includes("row-12"), `row-12 visible:\n${initial}`);

    await sendKey(agentower, "k"); // wraps to the last pane
    const out = await waitFor(
      agentower,
      (o) => selectedLine(o).includes("row-20"),
    );
    assertStringIncludes(out, "↑ 9 more");
    assertFalse(out.includes("row-09"), `row-09 still visible:\n${out}`);
    // Every visible pane keeps its own row 1: 11 prompts, each once.
    const prompts = out.match(/row-\d\d/g) ?? [];
    assertEquals(prompts.length, 11);
    assertEquals(new Set(prompts).size, 11);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S42: each pane is a four-row card — a padding row above and below its two
// content rows — and the selection marker runs down all four rows.
test("S42: the selected card carries the marker on all four rows", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running", prompt: "card-first" });
    await createClaudePane({ status: "idle", prompt: "card-second" });
    const agentower = await spawnAgentower();
    const lines = (await captureOutput(agentower)).split("\n");
    const marked = lines.flatMap((l, i) => (l.startsWith("▌") ? [i] : []));
    assertEquals(marked.length, 4, `marker rows: ${marked}`);
    assertEquals(
      marked[3] - marked[0],
      3,
      `marker rows not contiguous: ${marked}`,
    );
    // The card's padding row comes first, so the pane's own row 1 is second.
    assertStringIncludes(lines[marked[1]], "card-first");
    // The list starts one row below the popup border, level with the preview
    // card's top edge.
    assertEquals(marked[0], 1);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S43: a short popup keeps the tall popup's layout: a blank top row, then
// four-row cards whose padding rows the marker runs down.
test("S43: a short popup keeps the card padding and the top row", async () => {
  await setupServer({ cols: 150, rows: 24 });
  try {
    await createClaudePane({ status: "running", prompt: "compact-first" });
    await createClaudePane({ status: "idle", prompt: "compact-second" });
    const agentower = await spawnAgentower();
    const lines = (await captureOutput(agentower)).split("\n");
    const marked = lines.flatMap((l, i) => (l.startsWith("▌") ? [i] : []));
    assertEquals(marked, [1, 2, 3, 4], `marker rows: ${marked}`);
    assertStringIncludes(lines[2], "compact-first");
    assertStringIncludes(lines[6], "compact-second");

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S44/S45: inside a popup tmux hands every key to Agentower, so the
// `prefix e` that opened it arrives as two keys. The harness server runs with
// `-f /dev/null`, so the prefix is read back instead of assuming C-b.
test("S44: prefix then e closes Agentower", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running" });
    const agentower = await spawnAgentower();
    const prefix = (await tmux(["show-options", "-gv", "prefix"])).trim();

    await sendKey(agentower, prefix);
    await sendKey(agentower, "e");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S45: prefix then another key keeps Agentower open and handles the key", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running", prompt: "row-a-xxx" });
    await createClaudePane({ status: "waiting", prompt: "row-b-yyy" });
    const agentower = await spawnAgentower();
    const prefix = (await tmux(["show-options", "-gv", "prefix"])).trim();

    await sendKey(agentower, prefix);
    await sendKey(agentower, "j");
    await waitFor(agentower, selectedIncludes("row-b-yyy"));

    await sendKey(agentower, "w");
    await waitFor(agentower, (o) => o.includes("wait/idle"));

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// One send-keys call writes both keys back to back, so they usually reach
// Agentower in a single read — the unsplit-chunk path S44 rarely takes.
test("S46: prefix and e sent together still close Agentower", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running" });
    const agentower = await spawnAgentower();
    const prefix = (await tmux(["show-options", "-gv", "prefix"])).trim();

    await tmux(["send-keys", "-t", agentower, prefix, "e"]);
    await waitForExit();
  } finally {
    await teardown();
  }
});

// Mouse reports are written straight to Agentower's pty, which is what tmux
// does for a popup once Agentower turns mouse mode on. Coordinates are the
// 0-based cells the unit tests for cardIndexAt use; press and release go out
// in one write, the way a terminal reports a click.
async function sendClick(
  target: string,
  button: number,
  cell: { x: number; y: number },
): Promise<void> {
  const at = `${cell.x + 1};${cell.y + 1}`;
  const seq = `\x1b[<${button};${at}M\x1b[<${button};${at}m`;
  const hex = [...new TextEncoder().encode(seq)].map((b) =>
    b.toString(16).padStart(2, "0")
  );
  await tmux(["send-keys", "-t", target, "-H", ...hex]);
}

// At 200×50 with no scrolling, card 0 spans rows 1-4 and card 1 rows 5-8.
const CARD_0 = { x: 2, y: 2 };
const CARD_1 = { x: 2, y: 6 };

test("S47: Agentower turns on SGR mouse reporting", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running" });
    const agentower = await spawnAgentower();
    const flags = await tmux([
      "display-message",
      "-t",
      agentower,
      "-p",
      "#{mouse_standard_flag}#{mouse_sgr_flag}",
    ]);
    assertEquals(flags.trim(), "11");

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S48: clicking a card selects it and clicking it again jumps", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running", prompt: "row-a" });
    const paneB = await createClaudePane({
      status: "running",
      prompt: "row-b",
    });
    const agentower = await spawnAgentower();

    await sendClick(agentower, 0, CARD_1);
    await waitFor(agentower, selectedIncludes("row-b"));

    await sendClick(agentower, 0, CARD_1);
    await waitForExit();

    const active = await tmux([
      "display-message",
      "-t",
      paneB,
      "-p",
      "#{pane_active}#{window_active}",
    ]);
    assertEquals(active.trim(), "11");
  } finally {
    await teardown();
  }
});

// A wheel event past either end must leave the selection where it is, which a
// waitFor cannot observe, so those steps check the screen after a settle delay
// long enough for a wrap-around render to have landed.
test("S49: the wheel moves the selection and stops at both ends", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running", prompt: "row-a" });
    await createClaudePane({ status: "running", prompt: "row-b" });
    await createClaudePane({ status: "running", prompt: "row-c" });
    const agentower = await spawnAgentower();
    const settle = () => new Promise((r) => setTimeout(r, 500));

    await sendClick(agentower, 64, CARD_0);
    await settle();
    assertStringIncludes(selectedLine(await captureOutput(agentower)), "row-a");

    await sendClick(agentower, 65, CARD_0);
    await waitFor(agentower, selectedIncludes("row-b"));
    await sendClick(agentower, 65, CARD_0);
    await waitFor(agentower, selectedIncludes("row-c"));

    await sendClick(agentower, 65, CARD_0);
    await settle();
    assertStringIncludes(selectedLine(await captureOutput(agentower)), "row-c");

    await sendClick(agentower, 64, CARD_0);
    await waitFor(agentower, selectedIncludes("row-b"));

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S50: right-clicking a card selects it and cycles its label", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running", prompt: "row-a" });
    const paneB = await createClaudePane({
      status: "running",
      prompt: "row-b",
    });
    const agentower = await spawnAgentower();

    await sendClick(agentower, 2, CARD_1);
    await waitFor(agentower, selectedIncludes("row-b"));
    await waitFor(agentower, selectedIncludes("review"), 4000);
    // The screen shows the label optimistically, ahead of the tmux write.
    let label = "";
    for (let i = 0; i < 40 && label !== "review"; i++) {
      label = (await tmux([
        "show-options",
        "-p",
        "-t",
        paneB,
        "-v",
        "@pane_user_label",
      ])).trim();
      if (label !== "review") await new Promise((r) => setTimeout(r, 50));
    }
    assertEquals(label, "review");

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S51: a key typed before the first frame still reaches the list", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running", prompt: "row-a" });
    await createClaudePane({ status: "running", prompt: "row-b" });
    // startDelayMs parks the key in the pane's tty while sh sleeps, so it is
    // already buffered when Agentower execs — the prefix+e symptom, without a
    // race. Before the entry module set raw mode ahead of the ink import, a
    // key delivered this early stayed invisible until the next keypress.
    const agentower = await spawnAgentower({
      waitForReady: false,
      startDelayMs: 600,
    });
    await sendKey(agentower, "j");

    await waitFor(agentower, selectedIncludes("row-b"), 8000);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S52: Ctrl+C during load still closes the popup", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running", prompt: "row-a" });
    const agentower = await spawnAgentower({ waitForReady: false });

    await sendKey(agentower, "C-c");

    await waitForExit();
  } finally {
    await teardown();
  }
});

function wheelDown(cell: { x: number; y: number }): string {
  return `\x1b[<${MOUSE_WHEEL_DOWN};${cell.x + 1};${cell.y + 1}M`;
}

test("S53: a burst of j in one write moves one row per key", async () => {
  await setupServer();
  try {
    for (const prompt of ["row-a", "row-b", "row-c", "row-d"]) {
      await createClaudePane({ status: "running", prompt });
    }
    const agentower = await spawnAgentower();

    await sendBurst(agentower, "jjj");

    await waitFor(agentower, selectedIncludes("row-d"));

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S54: a wheel burst moves per event and clamps at the end", async () => {
  await setupServer();
  try {
    for (const prompt of ["row-a", "row-b", "row-c", "row-d"]) {
      await createClaudePane({ status: "running", prompt });
    }
    const agentower = await spawnAgentower();

    await sendBurst(agentower, wheelDown(CARD_0).repeat(3));
    await waitFor(agentower, selectedIncludes("row-d"));

    // Already on the last row: a second fling must not wrap back to the top.
    await sendBurst(agentower, wheelDown(CARD_0).repeat(3));
    await new Promise((r) => setTimeout(r, 300));
    assertEquals(
      selectedIncludes("row-d")(await captureOutput(agentower)),
      true,
    );

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S53b: j then Enter in one write jumps to the row j moved to; qq quits", async () => {
  await setupServer();
  const root = await mkdtemp("/tmp/agentower-burst-");
  try {
    await mkdir(`${root}/free-S53b`);
    await createFreeSession("free-S53b", `${root}/free-S53b`);
    await createClaudePane({ status: "running", prompt: "row-a" });
    const paneB = await createClaudePane({
      status: "running",
      prompt: "row-b",
    });
    await createClaudePane({ status: "running", prompt: "row-c" });
    let agentower = await spawnAgentower();
    await waitFor(agentower, selectedIncludes("row-a"));

    await sendBurst(agentower, "j\r");
    await waitForExit();
    assertEquals(
      (await tmux(["display-message", "-t", paneB, "-p", "#{pane_active}"]))
        .trim(),
      "1",
    );
    assertEquals(
      (await tmux(["display-message", "-t", paneB, "-p", "#{window_active}"]))
        .trim(),
      "1",
    );

    agentower = await spawnAgentower();
    await waitFor(agentower, (o) => o.includes("row-c"));
    await sendBurst(agentower, "qq");
    await waitForExit();

    // The free screen comes after a fetch, so the Enter after `f` is dropped
    // rather than jumping to the agent the screen is leaving.
    agentower = await spawnAgentower();
    await waitFor(agentower, (o) => o.includes("row-c"));
    await sendBurst(agentower, "f\r");
    await waitFor(agentower, (o) => o.includes("free-S53b"));
    await new Promise((r) => setTimeout(r, 300));
    assertStringIncludes(await captureOutput(agentower), "free-S53b");
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
    await rm(root, { recursive: true }).catch(() => {});
  }
});

async function waitForLabel(pane: string, label: string): Promise<void> {
  const deadline = Date.now() + 4000;
  let value = "";
  while (Date.now() < deadline) {
    value = (
      await tmux(["display-message", "-p", "-t", pane, "#{@pane_user_label}"])
    ).trim();
    if (value === label) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`${pane} label: expected "${label}", got "${value}"`);
}

test("S53c: label keys in one write step one by one, on the row j moved to", async () => {
  await setupServer();
  try {
    const paneA = await createClaudePane({
      status: "running",
      prompt: "label-a",
    });
    const paneB = await createClaudePane({
      status: "running",
      prompt: "label-b",
    });
    const agentower = await spawnAgentower();
    await waitFor(agentower, selectedIncludes("label-a"));

    // Right Right: the second press steps from the label the first one left.
    await sendBurst(agentower, "\x1b[C\x1b[C");
    await waitFor(agentower, selectedIncludes("parked"), 4000);
    await waitForLabel(paneA, "parked");

    await sendBurst(agentower, "j\x1b[C");
    await waitFor(
      agentower,
      (o) => selectedIncludes("label-b")(o) && selectedIncludes("review")(o),
      4000,
    );
    await waitForLabel(paneB, "review");
    await waitForLabel(paneA, "parked");

    // q in the same write: both chained writes still reach tmux before exit.
    await sendBurst(agentower, "\x1b[C\x1b[Cq");
    await waitForExit();
    await waitForLabel(paneB, "feedback");
  } finally {
    await teardown();
  }
});

// The progress segment used to arrive with the first tick, a full second after
// the popup opened, shifting the row under the cursor. main() now reads it
// before render, so it is on the frame spawnAgentower waits for. A corrupt
// usage file rides along: the footer read sits behind the same tick body, and
// the list and the progress segment must survive it.
test("S55: task progress is on the first frame, past a corrupt usage file", async () => {
  const originalHome = process.env.HOME;
  const fixtureHome = join(import.meta.dirname, "fixtures/task-progress-home");
  const tempHome = await mkdtemp("/tmp/agentower-e2e-home-");
  await mkdir(`${tempHome}/.claude`, { recursive: true });
  await copyDirRecursive(
    `${fixtureHome}/.claude/tasks`,
    `${tempHome}/.claude/tasks`,
  );
  const usageDir = `${tempHome}/.local/state/agent-usage`;
  await mkdir(usageDir, { recursive: true });
  await writeFile(`${usageDir}/claude.json`, "{not json at all");

  const cacheDir = process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH ??
    (originalHome ? `${originalHome}/Library/Caches/bun/@t@` : undefined);
  const env: Record<string, string> = { HOME: tempHome };
  if (cacheDir !== undefined) env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = cacheDir;

  await setupServer();
  try {
    await createClaudePane({
      status: "idle",
      prompt: "row-progress",
      lastTool: "Read",
      sessionId: "sess-A",
    });
    const agentower = await spawnAgentower({ env });

    // No waitFor: spawnAgentower already returned on the first frame, so a
    // segment that only arrives with the tick would not be here yet.
    const first = await captureOutput(agentower);
    assertStringIncludes(first, "2/3");
    assertStringIncludes(first, "row-progress");

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
    await rm(tempHome, { recursive: true });
  }
});

async function copyDirRecursive(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const src = `${from}/${entry.name}`;
    const dst = `${to}/${entry.name}`;
    if (entry.isDirectory()) await copyDirRecursive(src, dst);
    else if (entry.isFile()) await copyFile(src, dst);
  }
}

// The branch column is read from HEAD on every tick rather than cached, so a
// checkout inside the pane has to move it. Nothing pinned that before: S38 only
// looks at the branch a repository was created with.
test("S56: a checkout while the popup is open moves the branch column", async () => {
  await setupServer();
  const root = await mkdtemp("/tmp/agentower-git-");
  try {
    await mkdir(`${root}/proj`, { recursive: true });
    await git(`${root}/proj`, "init", "-q", "-b", "main");
    await git(`${root}/proj`, "commit", "-q", "--allow-empty", "-m", "init");

    await createClaudePane({
      status: "idle",
      prompt: "main-row",
      cwd: `${root}/proj`,
    });
    const agentower = await spawnAgentower();
    await waitFor(agentower, (o) => o.includes("main"));

    await git(`${root}/proj`, "checkout", "-q", "-b", "other");

    await waitFor(agentower, (o) => o.includes("other"), 4000);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
    await rm(root, { recursive: true }).catch(() => {});
  }
});

// branchMax used to be measured in UTF-16 units while repoMax a line above used
// display cells, so a CJK branch got half the room it needed and was cut short
// even with the column wide enough to hold it.
test("S57: a CJK branch name gets the width it actually occupies", async () => {
  await setupServer();
  const root = await mkdtemp("/tmp/agentower-git-");
  try {
    await mkdir(`${root}/proj`, { recursive: true });
    await git(`${root}/proj`, "init", "-q", "-b", "機能追加");
    await git(`${root}/proj`, "commit", "-q", "--allow-empty", "-m", "init");

    await createClaudePane({
      status: "idle",
      prompt: "cjk-row",
      cwd: `${root}/proj`,
    });
    const agentower = await spawnAgentower();
    const out = await waitFor(agentower, (o) => o.includes("cjk-row"));
    const lines = listColumn(out);
    const row = lines[lines.findIndex((l) => l.includes("cjk-row")) + 1] ?? "";

    assertStringIncludes(row, "機能追加");

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
    await rm(root, { recursive: true }).catch(() => {});
  }
});

// S103: Claude's Bash `cd` moves @pane_cwd and leaves the agent process where it
// started, so the row and the preview keep naming the launch directory.
test("S103: row and preview show the launch directory, not @pane_cwd", async () => {
  await setupServer();
  const root = await mkdtemp("/tmp/agentower-git-");
  try {
    for (
      const [name, branch] of [["launched", "topic"], ["elsewhere", "other"]]
    ) {
      await mkdir(`${root}/${name}`, { recursive: true });
      await git(`${root}/${name}`, "init", "-q", "-b", branch);
      await git(
        `${root}/${name}`,
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "init",
      );
    }

    await createClaudePane({
      status: "idle",
      prompt: "launch-row",
      startDir: `${root}/launched`,
      cwd: `${root}/elsewhere`,
    });
    const agentower = await spawnAgentower();
    const out = await waitFor(agentower, (o) => o.includes("launch-row"));

    const lines = listColumn(out);
    const row = lines[lines.findIndex((l) => l.includes("launch-row")) + 1] ??
      "";
    assertStringIncludes(row, "launched");
    assertStringIncludes(row, "topic");
    assertStringIncludes(out, "/launched");
    assertFalse(out.includes("elsewhere"), `@pane_cwd leaked: ${out}`);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
    await rm(root, { recursive: true }).catch(() => {});
  }
});

// The list column of each captured line, cut at the preview card's left edge.
function listColumn(out: string): string[] {
  return out.split("\n").map((l) => l.split(/[│╭╰]/)[0]);
}

// Row-2 segment widths used to be code-point counts, so a CJK file or subagent
// name passed the budget at half its real width and Ink wrapped the row, which
// pushed every pane below it down one line.
test("S58: CJK row-2 segments stay on their row", async () => {
  await setupServer({ cols: 130, rows: 40 });
  try {
    await createClaudePane({
      status: "running",
      prompt: "cjk-seg-row",
      currentTool: "Edit",
      lastEditFile: "/x/設計ドキュメント草案メモ版.md",
      subagents: "探索エージェント:a",
    });
    await createClaudePane({ status: "idle", prompt: "below-row" });
    const agentower = await spawnAgentower();
    const out = await waitFor(agentower, (o) => o.includes("below-row"));
    const list = listColumn(out);
    const first = list.findIndex((l) => l.includes("cjk-seg-row"));
    // Four-row cards: the next pane's row 1 is four lines further down.
    assertStringIncludes(list[first + 4] ?? "", "below-row", out);
    // splitLayout gives the list 78 of the 130 columns.
    for (const l of list) {
      const used = stringCells(l.trimEnd());
      assertEquals(used <= 78, true, `list line overflows: ${l}`);
    }

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// cell_width counted an emoji as one cell while tmux draws two, so an emoji
// prompt overflowed row 1 and wrapped the card.
test("S59: an emoji prompt is truncated to the row instead of wrapping", async () => {
  await setupServer({ cols: 130, rows: 40 });
  try {
    await createClaudePane({ status: "idle", prompt: "🎉".repeat(40) });
    await createClaudePane({ status: "idle", prompt: "below-row" });
    const agentower = await spawnAgentower();
    const out = await waitFor(agentower, (o) => o.includes("below-row"));
    const list = listColumn(out);
    const first = list.findIndex((l) => l.includes("🎉"));
    assertStringIncludes(list[first], "…", out);
    assertStringIncludes(list[first + 4] ?? "", "below-row", out);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// capture-pane ends its last row with a newline too; split as-is, that became
// an empty preview row under the pane's real bottom row.
test("S60: the preview's last row is the pane's last row", async () => {
  await setupServer({ cols: 120, rows: 40 });
  try {
    await printingClaudePane(
      "i=1; while [ $i -le 60 ]; do echo L$i; i=$((i+1)); done; printf BOTTOM",
    );
    const agentower = await spawnAgentower();
    const out = await waitFor(agentower, (o) => o.includes("BOTTOM"));
    const rows = out.split("\n");
    const bottomBorder = rows.findIndex((l) => l.includes("╰"));
    assertStringIncludes(rows[bottomBorder - 1], "BOTTOM", out);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// tmux accepts ':' in a session name, but `name:win.pane` built from it cannot
// be resolved again, so preview and jump both addressed nothing.
test("S61: a pane in a session named with ':' previews and is jumped to", async () => {
  await setupServer({ cols: 120, rows: 40 });
  try {
    const stub = `/tmp/agentower-e2e-bin-${process.pid}/.claude-wrapped`;
    const paneId = (await tmux([
      "new-session",
      "-d",
      "-P",
      "-F",
      "#{pane_id}",
      "-s",
      "proj:v2",
      "-x",
      "120",
      "-y",
      "40",
      `sh -c 'yes "" | head -60; printf COLON-MARK; exec ${stub} 99999'`,
    ])).trim();
    await waitForCommand(paneId, ".claude-wrapped");
    await tmux(["set-option", "-p", "-t", paneId, "@pane_agent", "claude"]);
    await tmux(["set-option", "-p", "-t", paneId, "@pane_status", "idle"]);
    // A second window made current, so the jump has a window to switch.
    const sessionId = (await tmux([
      "display-message",
      "-p",
      "-t",
      paneId,
      "#{session_id}",
    ])).trim();
    await tmux(["new-window", "-t", sessionId, "-n", "other"]);
    const agentower = await spawnAgentower();
    await waitFor(agentower, (o) => o.includes("COLON-MARK"));

    await sendKey(agentower, "Enter");
    await waitForExit();
    const windowActive = (await tmux([
      "display-message",
      "-p",
      "-t",
      paneId,
      "#{window_active}",
    ])).trim();
    assertEquals(windowActive, "1", "the pane's window was not selected");
  } finally {
    await teardown();
  }
});

// A live claude pane whose screen is whatever `script` prints before the stub
// takes over. Printed by the pane itself: the suite's write scope does not
// reach the pane's tty.
async function printingClaudePane(script: string): Promise<string> {
  const stub = `/tmp/agentower-e2e-bin-${process.pid}/.claude-wrapped`;
  if (script.includes("'")) throw new Error("script must not contain '");
  const paneId = (await tmux([
    "new-window",
    "-d",
    "-t",
    "test",
    "-P",
    "-F",
    "#{pane_id}",
    `sh -c '${script}; exec ${stub} 99999'`,
  ])).trim();
  await waitForCommand(paneId, ".claude-wrapped");
  await tmux(["set-option", "-p", "-t", paneId, "@pane_agent", "claude"]);
  await tmux(["set-option", "-p", "-t", paneId, "@pane_status", "idle"]);
  return paneId;
}

async function waitForCommand(paneId: string, cmd: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const cur = (await tmux([
      "display-message",
      "-p",
      "-t",
      paneId,
      "#{pane_current_command}",
    ])).trim();
    if (cur === cmd) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`pane ${paneId} never ran ${cmd}`);
}

// A selected pane hidden by the filter left selectedPaneId pointing at it, so
// the cursor sat on another row and then jumped back when the pane returned.
test("S62: a filtered-out selection stays on the row it moved to", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "idle", prompt: "row-a" });
    const paneB = await createClaudePane({
      status: "waiting",
      prompt: "row-b",
    });
    const agentower = await spawnAgentower();
    await sendKey(agentower, "j");
    await waitFor(agentower, selectedIncludes("row-b"));
    await sendKey(agentower, "w");
    await waitFor(agentower, (o) => o.includes("wait/idle"));

    await tmux(["set-option", "-p", "-t", paneB, "@pane_status", "running"]);
    await waitFor(agentower, (o) => !o.includes("row-b"), 4000);
    await waitFor(agentower, selectedIncludes("row-a"));

    await tmux(["set-option", "-p", "-t", paneB, "@pane_status", "waiting"]);
    const back = await waitFor(agentower, (o) => o.includes("row-b"), 4000);
    assertStringIncludes(selectedLine(back), "row-a", back);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// capture-pane returns tabs as a literal \t. Counted as one cell and expanded
// by the terminal afterwards, a tab pushed the rest of its preview line, and
// the card's right border with it, several columns right.
test("S63: a tab in the pane keeps the preview's right border in place", async () => {
  await setupServer({ cols: 120, rows: 40 });
  try {
    await printingClaudePane(
      String.raw`yes "" | head -50; printf "a\tb\tTAB-MARK"`,
    );
    const agentower = await spawnAgentower();
    const out = await waitFor(agentower, (o) => o.includes("TAB-MARK"));
    const rows = out.split("\n");
    const tabRow = rows.find((l) => l.includes("TAB-MARK")) ?? "";
    const plainRow = rows[rows.indexOf(tabRow) - 1];
    assertStringIncludes(tabRow, "a       b       TAB-MARK", out);
    assertEquals(
      stringCells(tabRow.trimEnd()),
      stringCells(plainRow.trimEnd()),
      out,
    );

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// ---- Attached clients ----
//
// A jump moves a tmux client. These helpers attach real clients to an `away`
// session so the switch into the agent panes' session is observable; S4's
// detached server has no client, which is why it can only check pane_active.
// `cat` echoes what a client types, which is how a scenario knows its
// keystroke was processed (and the client's activity updated).

async function createAwaySession(): Promise<void> {
  await tmux([
    "new-session",
    "-d",
    "-s",
    "away",
    "-x",
    "200",
    "-y",
    "50",
    "cat",
  ]);
}

async function clientView(
  clientName: string,
): Promise<{ session: string; pane: string }> {
  const out = await tmux([
    "list-clients",
    "-F",
    "#{client_name}\t#{client_session}\t#{pane_id}",
  ]);
  const row = out.split("\n").map((l) => l.split("\t"))
    .find(([name]) => name === clientName);
  if (!row) throw new Error(`client ${clientName} not listed:\n${out}`);
  return { session: row[1], pane: row[2] };
}

async function waitForClientPane(
  clientName: string,
  pane: string,
): Promise<{ session: string; pane: string }> {
  const deadline = Date.now() + 5000;
  let view = await clientView(clientName);
  while (view.pane !== pane && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    view = await clientView(clientName);
  }
  return view;
}

async function windowAlive(): Promise<boolean> {
  const names = await tmux([
    "list-windows",
    "-t",
    "test",
    "-F",
    "#{window_name}",
  ]);
  return names.split("\n").includes("agentower");
}

// The popup runs in a window here, as everywhere in the suite, and the env
// stands in for what bind-key e writes. Typing into B makes B the client a
// switch-client without -c would move.
test("S128: popup Enter jumps the client that opened it, not the one with input last", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running", prompt: "row-a" });
    const paneB = await createClaudePane({
      status: "running",
      prompt: "row-b",
    });
    await createAwaySession();
    const clientA = await attachClient("away");
    const clientB = await attachClient("away");
    const ttyA = (await tmux([
      "display-message",
      "-c",
      clientA.clientName,
      "-p",
      "#{client_tty}",
    ])).trim();
    const agentower = await spawnAgentower({
      env: { AGENTOWER_FROM_CLIENT: ttyA },
    });

    await sendKey(clientB.hostPane, "Z");
    await waitFor("away", (o) => o.includes("Z"));
    await sendKey(agentower, "Down");
    await waitFor(agentower, selectedIncludes("row-b"));
    await sendKey(agentower, "Enter");
    await waitForExit();

    assertEquals(
      await waitForClientPane(clientA.clientName, paneB),
      { session: "test", pane: paneB },
    );
    assertEquals((await clientView(clientB.clientName)).session, "away");
  } finally {
    await teardown();
  }
});

// ---- Free windows (f) ----
//
// The free unit is a window. These scenarios mostly make one in a session of
// its own, which runs `cat`, as `away` does: a login shell would put the
// developer's own prompt into the preview. A row shows its window's directory
// and nothing of the session, so every window a scenario picks has a directory
// of its own and is picked by that name. `test:0` (the shell setupServer
// starts), `away` and attachClient's `clienthost-N` are free windows too, all
// in the directory the suite was started from, and cannot be told apart.
// Agentower's own window is not: it leaves out the pane it runs in.

async function createFreeSession(name: string, cwd?: string): Promise<string> {
  const dir = cwd ?? `${await sandboxHomePath()}/${name}`;
  await mkdir(dir, { recursive: true });
  return (await tmux([
    "new-session",
    "-d",
    "-P",
    "-F",
    "#{pane_id}",
    "-s",
    name,
    "-x",
    "200",
    "-y",
    "50",
    "-c",
    dir,
    "cat",
  ])).trim();
}

// Row 2 of each free window ends in its elapsed column. Row 1 can end the same
// way only through a directory or branch name, so a scenario that counts keeps
// test:0, which shows wherever the suite was started, out of the list.
function freeRowCount(out: string): number {
  return listColumn(out).filter((l) => /(\d+[smhd]|·)\s*$/.test(l)).length;
}

function freeRow(out: string, name: string): string {
  return listColumn(out).find((l) => l.includes(name)) ?? "";
}

// The pill's left cap is part of the match: the free screen's empty state
// says "No free windows" too.
const onFreeScreen = (o: string) => o.includes("\u{E0B6} free windows");

// By the marker's screen row rather than the selected text: two free windows
// in one directory read alike (an attached client's `tmux` beside `cat`).
const selectedRow = (o: string) =>
  o.split("\n").findIndex((l) => l.includes("▌"));

async function selectFreeRow(agentower: string, name: string): Promise<void> {
  for (let i = 0; i < 8; i++) {
    const out = await captureOutput(agentower);
    if (selectedLine(out).includes(name)) return;
    const before = selectedRow(out);
    await sendKey(agentower, "j");
    await waitFor(agentower, (o) => selectedRow(o) !== before);
  }
  throw new Error(`free window ${name} never became the selection`);
}

test("S70: f lists the windows without an agent and f again restores the agent list", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running", prompt: "row-a" });
    await createClaudePane({ status: "running", prompt: "row-b" });
    await createFreeSession("free-alpha");
    await createFreeSession("free-beta");
    await tmux(["kill-window", "-t", "test:0"]);
    const agentower = await spawnAgentower();
    assertFalse((await captureOutput(agentower)).includes("free-alpha"));
    await sendKey(agentower, "Down");
    await waitFor(agentower, selectedIncludes("row-b"));

    await sendKey(agentower, "f");
    const free = await waitFor(agentower, onFreeScreen);
    const rows = listColumn(free).join("\n");
    assertStringIncludes(rows, "free-alpha");
    assertStringIncludes(rows, "free-beta");
    assertFalse(free.includes("row-a") || free.includes("row-b"), free);
    const labelled = listColumn(free).filter((l) =>
      ["free-alpha", "free-beta"].some((name) => l.includes(name))
    );
    assertEquals(labelled.length, 2, free);
    assertEquals(freeRowCount(free), 2, free);
    assertStringIncludes(labelled[0], "▌", free);

    await sendKey(agentower, "f");
    const back = await waitFor(agentower, (o) => !onFreeScreen(o));
    assertStringIncludes(selectedLine(back), "row-b");
    assertFalse(listColumn(back).join("\n").includes("free-alpha"), back);

    await sendKey(agentower, "f");
    await waitFor(agentower, onFreeScreen);
    await sendKey(agentower, "Enter");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S71: sidebar Enter on a free window moves the client into it", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running", prompt: "row-a" });
    const target = await createFreeSession("free-target");
    await createAwaySession();
    const { clientName } = await attachClient("away");
    const agentower = await spawnAgentower({ args: ["--sidebar"] });

    await sendKey(agentower, "f");
    await waitFor(agentower, onFreeScreen);
    await selectFreeRow(agentower, "free-target");
    await sendKey(agentower, "Enter");

    assertEquals(
      await waitForClientPane(clientName, target),
      { session: "free-target", pane: target },
    );
    assertEquals(await windowAlive(), true);
    assertEquals(onFreeScreen(await captureOutput(agentower)), true);

    await sendKey(agentower, "q");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S72: only a worktree with leftover changes carries the mark", async () => {
  await setupServer();
  const root = await mkdtemp("/tmp/agentower-free-");
  try {
    for (const dir of ["dirty-a", "dirty-b", "clean-c"]) {
      await mkdir(`${root}/${dir}`);
      await git(`${root}/${dir}`, "init", "-q", "-b", "main");
      await git(`${root}/${dir}`, "commit", "-q", "--allow-empty", "-m", "i");
    }
    await mkdir(`${root}/plain-d`);
    await writeFile(`${root}/dirty-a/leftover.txt`, "x");
    await writeFile(`${root}/dirty-b/leftover.txt`, "x");

    await createClaudePane({ status: "running", prompt: "row-a" });
    await createFreeSession("s-one", `${root}/dirty-a`);
    await createFreeSession("s-two", `${root}/dirty-b`);
    await createFreeSession("s-three", `${root}/clean-c`);
    await createFreeSession("s-four", `${root}/plain-d`);
    const agentower = await spawnAgentower();
    await sendKey(agentower, "f");
    const out = await waitFor(
      agentower,
      (o) =>
        freeRow(o, "dirty-a").includes("±") &&
        freeRow(o, "dirty-b").includes("±"),
    );

    assertStringIncludes(freeRow(out, "dirty-a"), "main");
    assertStringIncludes(freeRow(out, "clean-c"), "main");
    assertFalse(/[±?]/.test(freeRow(out, "clean-c")), freeRow(out, "clean-c"));
    assertStringIncludes(freeRow(out, "plain-d"), "plain-d");
    assertFalse(freeRow(out, "plain-d").includes("main"));
    assertFalse(/[±?]/.test(freeRow(out, "plain-d")), freeRow(out, "plain-d"));
    assertFalse(listColumn(out).join("\n").includes("s-one"), out);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
    await rm(root, { recursive: true }).catch(() => {});
  }
});

test("S73: with no agent pane, f still reaches the free windows", async () => {
  await setupServer();
  try {
    await createFreeSession("free-solo");
    const agentower = await spawnAgentower();
    const empty = await captureOutput(agentower);
    assertStringIncludes(empty, "No agents");
    assertStringIncludes(empty, " free");

    await sendKey(agentower, "f");
    const free = await waitFor(agentower, onFreeScreen);
    assertStringIncludes(listColumn(free).join("\n"), "free-solo");

    await sendKey(agentower, "f");
    await waitFor(agentower, (o) => o.includes("No agents"));
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S73b: with an agent in every window, the free screen says so and f goes back", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running", prompt: "row-a" });
    await tmux(["kill-window", "-t", "test:0"]);
    const agentower = await spawnAgentower();

    await sendKey(agentower, "w");
    await waitFor(
      agentower,
      (o) => o.includes("No unlabeled agents waiting or idle"),
    );
    await sendKey(agentower, "f");
    const none = await waitFor(
      agentower,
      (o) => o.includes("No free windows"),
    );
    assertStringIncludes(none, "Every window has an agent");
    assertStringIncludes(none, " agents");

    await sendKey(agentower, "f");
    await waitFor(
      agentower,
      (o) => o.includes("No unlabeled agents waiting or idle"),
    );
    await sendKey(agentower, "w");
    await waitFor(agentower, selectedIncludes("row-a"));
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S74: the agent-only keys do nothing on the free screen", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running", prompt: "row-a" });
    const panes = [
      await createFreeSession("free-one"),
      await createFreeSession("free-two"),
    ];
    const agentower = await spawnAgentower();
    await sendKey(agentower, "f");
    const first = selectedLine(await waitFor(agentower, onFreeScreen));

    await sendKey(agentower, "m");
    await sendKey(agentower, "Right");
    await sendKey(agentower, "Left");
    await sendKey(agentower, "w");
    await sendClick(agentower, 2, CARD_1);
    // The move is handled after the keys above, so once it shows they have
    // all been through dispatch. It lands on the second card only if the
    // right-click left the selection on the first.
    await sendKey(agentower, "j");
    const moved = await waitFor(agentower, (o) => selectedLine(o) !== first);
    assertFalse(moved.includes("wait/idle"), moved);
    assertEquals(
      moved.split("\n").findIndex((l) => l.includes("▌")),
      CARD_1.y - 1,
      moved,
    );
    for (const pane of panes) {
      const label = await tmux([
        "show-options",
        "-pqv",
        "-t",
        pane,
        "@pane_user_label",
      ]);
      assertEquals(label.trim(), "");
    }

    // The free screen's hint bar never shows the cycle's pill, but a started
    // cycle would open the closed preview.
    const popupPreview = (o: string) => /╭─ (?!Usage)/.test(o);
    assertEquals(popupPreview(await captureOutput(agentower)), true);
    await sendKey(agentower, "p");
    await waitFor(agentower, (o) => !popupPreview(o));
    await sendKey(agentower, "a");
    await new Promise((r) => setTimeout(r, 1500));
    const afterA = await captureOutput(agentower);
    assertFalse(popupPreview(afterA), afterA);

    await sendKey(agentower, "f");
    const back = await waitFor(agentower, (o) => !onFreeScreen(o));
    assertFalse(back.includes("wait/idle"), back);
    assertStringIncludes(selectedLine(back), "row-a");

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S75: a window whose agent has exited is free and shows none of its old values", async () => {
  await setupServer();
  const root = await mkdtemp("/tmp/agentower-free-");
  try {
    await mkdir(`${root}/fresh-place`);
    await createClaudePane({ status: "running", prompt: "row-a" });
    const pane = await createFreeSession("stale-sess", `${root}/fresh-place`);
    for (
      const [key, value] of [
        ["@pane_agent", "claude"],
        ["@pane_status", "running"],
        ["@pane_cwd", "/tmp/old-place-S75"],
        ["@pane_prompt", "stale-prompt-S75"],
        ["@pane_worktree_branch", "stale-branch-S75"],
      ]
    ) {
      await tmux(["set-option", "-p", "-t", pane, key, value]);
    }
    const agentower = await spawnAgentower();
    assertFalse((await captureOutput(agentower)).includes("stale-prompt-S75"));

    await sendKey(agentower, "f");
    await waitFor(agentower, onFreeScreen);
    await selectFreeRow(agentower, "fresh-place");
    const out = await captureOutput(agentower);
    for (
      const old of ["old-place-S75", "stale-prompt-S75", "stale-branch-S75"]
    ) {
      assertFalse(out.includes(old), `${old} leaked:\n${out}`);
    }

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
    await rm(root, { recursive: true }).catch(() => {});
  }
});

test("S76: free rows stay on their own two lines at the narrowest width", async () => {
  await setupServer({ cols: 40 });
  const root = await mkdtemp("/tmp/agentower-free-");
  try {
    const long = "-a-directory-name-longer-than-the-list-column-is-wide";
    const names = ["nm-one", "nm-two", "nm-three"];
    for (const name of names) {
      const dir = `${root}/${name}${long}`;
      await mkdir(dir);
      await git(dir, "init", "-q", "-b", "a-rather-long-branch-name");
      await git(dir, "commit", "-q", "--allow-empty", "-m", "i");
      await createFreeSession(name, dir);
    }
    await createClaudePane({ status: "running", prompt: "row-a" });
    const agentower = await spawnAgentower();
    await sendKey(agentower, "f");
    const out = await waitFor(
      agentower,
      (o) => onFreeScreen(o) && listColumn(o).some((l) => l.includes("nm-two")),
    );
    const lines = listColumn(out);

    for (const name of names) {
      const at = lines.findIndex((l) => l.includes(name + "-"));
      assertEquals(at >= 0, true, `${name} missing:\n${out}`);
      assertEquals(
        lines.filter((l) => l.includes(name + "-")).length,
        1,
        `${name} drawn more than once:\n${out}`,
      );
      assertStringIncludes(lines[at + 1], "cat", out);
    }
    for (const line of lines) {
      assertEquals(stringCells(line.trimEnd()) <= 40, true, line);
    }

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
    await rm(root, { recursive: true }).catch(() => {});
  }
});

test("S77: the leftover check does not run a program a repository's config names", async () => {
  await setupServer();
  const root = await mkdtemp("/tmp/agentower-free-");
  try {
    const repo = `${root}/hooked`;
    const marker = `${root}/fsmonitor-ran`;
    await mkdir(repo);
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "commit", "-q", "--allow-empty", "-m", "i");
    await writeFile(`${repo}/leftover.txt`, "x");
    await writeFile(
      `${root}/hook.sh`,
      `#!/bin/sh\ntouch ${marker}\n`,
      { mode: 0o755 },
    );
    await git(repo, "config", "core.fsmonitor", `${root}/hook.sh`);

    await createClaudePane({ status: "running", prompt: "row-a" });
    await createFreeSession("s-hooked", repo);
    const agentower = await spawnAgentower();
    await sendKey(agentower, "f");
    await waitFor(agentower, (o) => freeRow(o, "hooked").includes("±"));
    assertFalse(
      await stat(marker).then(() => true, () => false),
      "core.fsmonitor from the repository's config was executed",
    );

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
    await rm(root, { recursive: true }).catch(() => {});
  }
});

test("S78: a spare window beside an agent's, in the same session, is free", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running", prompt: "row-a" });
    const dir = `${await sandboxHomePath()}/spare-win`;
    await mkdir(dir, { recursive: true });
    const spare = (await tmux([
      "new-window",
      "-d",
      "-t",
      "test",
      "-c",
      dir,
      "-P",
      "-F",
      "#{pane_id}",
      "cat",
    ])).trim();
    await tmux(["kill-window", "-t", "test:0"]);
    const agentower = await spawnAgentower();
    await sendKey(agentower, "f");
    await waitFor(agentower, onFreeScreen);
    await selectFreeRow(agentower, "spare-win");
    const out = await captureOutput(agentower);
    // Neither the agent's window nor Agentower's own is among them.
    assertEquals(freeRowCount(out), 1, out);

    await sendKey(agentower, "Enter");
    await waitForExit();
    const active = (await tmux([
      "display-message",
      "-p",
      "-t",
      spare,
      "#{window_active}",
    ])).trim();
    assertEquals(active, "1", "the spare window was not selected");
  } finally {
    await teardown();
  }
});

test("S79: a split free window names what its other panes run", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running", prompt: "row-a" });
    const split = await createFreeSession("free-split");
    await createFreeSession("free-whole");
    await tmux(["split-window", "-d", "-t", split, "tail", "-f", "/dev/null"]);
    const agentower = await spawnAgentower();
    await sendKey(agentower, "f");
    const out = await waitFor(
      agentower,
      (o) => listColumn(o).some((l) => l.includes("cat  + tail")),
    );
    const lines = listColumn(out);

    const row = (name: string) => lines.findIndex((l) => l.includes(name));
    assertEquals(row("free-whole") >= 0, true, out);
    assertStringIncludes(lines[row("free-split") + 1], "cat  + tail", out);
    assertFalse(lines[row("free-whole") + 1].includes("+"), out);
    assertEquals(lines.filter((l) => l.includes(" + ")).length, 1, out);
    assertFalse(lines.some((l) => /free-(split|whole):\d/.test(l)), out);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S80: an empty list centres its message and keeps the hint bar", async () => {
  await setupServer({ cols: 130, rows: 40 });
  try {
    const agentower = await spawnAgentower();
    const lines = (await captureOutput(agentower)).split("\n");

    const centre = (line: string) =>
      (line.length - line.trimStart().length) + line.trim().length / 2;
    const title = lines.findIndex((l) => l.trim() === "No agents");
    const out = lines.join("\n");
    assertEquals(title > 10 && title < 28, true, out);
    assertEquals(
      lines[title + 1].trim(),
      "Start claude, codex, opencode or agy in a tmux pane",
      out,
    );
    // 39 is the middle of the 78-cell list column at 130 columns.
    assertEquals(Math.abs(centre(lines[title]) - 39) <= 1, true, out);
    assertEquals(Math.abs(centre(lines[title + 1]) - 39) <= 1, true, out);
    assertStringIncludes(out, " free");
    assertFalse(out.includes("next wait"), out);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// ---- Stacked layout (below 130 columns) ----
//
// 121×40 is the inner size of the popup on a 123×53 client. The preview card
// and the Usage card are the only lines that open with a border corner.

function cardEdges(lines: string[]): { top: number; bottom: number }[] {
  const edges: { top: number; bottom: number }[] = [];
  lines.forEach((l, i) => {
    if (l.startsWith("╭")) edges.push({ top: i, bottom: -1 });
    if (l.startsWith("╰") && edges.length > 0) edges.at(-1)!.bottom = i;
  });
  return edges;
}

test("S81: a narrow popup puts the preview and the usage card under the list", async () => {
  await setupServer({ cols: 121, rows: 40 });
  try {
    await printingClaudePane(
      String.raw`yes "" | head -50; printf "STACK-MARK"`,
    );
    await printingClaudePane(
      String.raw`yes "" | head -50; printf "STACK-MARK"`,
    );
    await writeUsageFixture("claude", [
      { label: "5h", usedPct: 42, resetsInSec: 6420 },
    ]);
    const agentower = await spawnAgentower();
    const out = await waitFor(
      agentower,
      (o) => o.includes("STACK-MARK") && footerLines(o).length === 1,
    );
    const lines = out.split("\n");
    const [preview, usage] = cardEdges(lines);
    const hint = lines.findIndex((l) => l.includes(" next wait"));
    const listRows = listCards(out).map((c) => c.index);

    assertEquals(listRows.length, 2, out);
    assertEquals(listRows.every((i) => i < preview.top), true, out);
    assertEquals(stringCells(lines[preview.top].trimEnd()), 121, out);
    assertEquals(usage.top > preview.bottom, true, out);
    assertEquals(stringCells(lines[usage.top].trimEnd()), 121, out);
    assertEquals(hint > usage.bottom, true, out);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S82: a long stacked list scrolls and leaves the preview its rows", async () => {
  await setupServer({ cols: 121, rows: 40 });
  try {
    for (let i = 0; i < 10; i++) {
      await createClaudePane({ status: "idle", prompt: `stack-row-${i}` });
    }
    const agentower = await spawnAgentower();
    const out = await waitFor(agentower, (o) => o.includes("↓ 7 more"));
    const lines = out.split("\n");
    const [preview] = cardEdges(lines);
    assertEquals(preview.bottom - preview.top + 1 >= 8, true, out);

    // Wheel over the preview leaves the selection; over the list it moves it.
    const before = selectedLine(out);
    await sendBurst(agentower, wheelDown({ x: 60, y: preview.top + 3 }));
    await new Promise((r) => setTimeout(r, 300));
    const still = await captureOutput(agentower);
    assertEquals(selectedLine(still), before, still);
    await sendBurst(agentower, wheelDown({ x: 2, y: 3 }));
    await waitFor(agentower, (o) => selectedLine(o) !== before);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S113: a short stacked list leaves the preview where a long one puts it", async () => {
  await setupServer({ cols: 121, rows: 40 });
  try {
    const edges = async () => {
      const agentower = await spawnAgentower();
      const out = await waitFor(
        agentower,
        (o) => o.includes("short-stack-0") && o.includes(" next wait"),
      );
      await sendKey(agentower, "Escape");
      await waitForExit();
      const [preview] = cardEdges(out.split("\n"));
      return { preview, out };
    };
    await createClaudePane({ status: "idle", prompt: "short-stack-0" });
    const one = await edges();
    for (let i = 1; i < 10; i++) {
      await createClaudePane({ status: "idle", prompt: `short-stack-${i}` });
    }
    const ten = await edges();

    assertEquals(one.preview, ten.preview, `${one.out}\n---\n${ten.out}`);
    assertEquals(one.preview.bottom - one.preview.top + 1, 22, one.out);
  } finally {
    await teardown();
  }
});

test("S83: an empty stacked list centres its message above the usage card", async () => {
  await setupServer({ cols: 121, rows: 40 });
  try {
    await writeUsageFixture("claude", [
      { label: "5h", usedPct: 42, resetsInSec: 6420 },
    ]);
    const agentower = await spawnAgentower();
    const out = await waitFor(agentower, (o) => footerLines(o).length === 1);
    const lines = out.split("\n");
    const centre = (line: string) =>
      (line.length - line.trimStart().length) + line.trim().length / 2;
    const title = lines.findIndex((l) => l.trim() === "No agents");
    const [usage] = cardEdges(lines);

    assertEquals(title >= 0 && title < usage.top, true, out);
    assertEquals(Math.abs(centre(lines[title]) - 60) <= 1, true, out);
    assertStringIncludes(out, " free");

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// ---- Preview toggle (p) ----

function cardTitles(out: string): string[] {
  const lines = out.split("\n");
  return cardEdges(lines).map((e) => lines[e.top]);
}

test("S84: a short stacked popup hides the preview until p", async () => {
  await setupServer({ cols: 121, rows: 23 });
  try {
    for (let i = 0; i < 10; i++) {
      await createClaudePane({ status: "idle", prompt: `short-row-${i}` });
    }
    await writeUsageFixture("claude", [
      { label: "5h", usedPct: 42, resetsInSec: 6420 },
    ]);
    const agentower = await spawnAgentower();
    const hidden = await waitFor(agentower, (o) => footerLines(o).length === 1);
    const titles = cardTitles(hidden);
    assertEquals(titles.length, 1, hidden);
    assertStringIncludes(titles[0], "Usage", hidden);
    const listed = hidden.split("\n").filter((l) => /short-row-\d/.test(l));
    // Three cards here, against the one the list keeps with the preview open.
    assertEquals(listed.length, 3, hidden);

    await sendKey(agentower, "p");
    const shown = await waitFor(agentower, (o) => cardTitles(o).length === 2);
    assertEquals(cardTitles(shown)[1].includes("Usage"), true, shown);

    await sendKey(agentower, "p");
    await waitFor(agentower, (o) => cardTitles(o).length === 1);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S85: p hides the side-by-side preview and widens the list", async () => {
  await setupServer({ cols: 200, rows: 50 });
  try {
    // A prompt longer than any list, so row 1 runs to the list's right edge.
    const long = "x".repeat(200);
    await createClaudePane({ status: "idle", prompt: `wide-row-a-${long}` });
    await createClaudePane({ status: "idle", prompt: `wide-row-b-${long}` });
    const agentower = await spawnAgentower();
    // splitLayout gives the list 120 of the 200 columns.
    const narrow = (o: string) =>
      o.includes("╭") &&
      listColumn(o).every((l) => stringCells(l.trimEnd()) <= 120);
    const wide = (o: string) =>
      !o.includes("╭") &&
      o.split("\n").some((l) => stringCells(l.trimEnd()) > 120);
    await waitFor(agentower, narrow);

    await sendKey(agentower, "p");
    await waitFor(agentower, wide);

    await sendKey(agentower, "p");
    await waitFor(agentower, narrow);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// ---- agentower --snapshot / --restore ----

const RESTORE_ID = "2a27164a-e95b-479b-8626-85430aea9cb3";

async function snapshotsDir(): Promise<string> {
  return join(await sandboxHomePath(), ".local/state/agentower/snapshots");
}

async function readSnapshots(): Promise<string[]> {
  return await readdir(await snapshotsDir()).catch(() => []);
}

// The state a reboot leaves: one saved generation and no server. start_time has
// one-second resolution, and a next server in the same second would take the
// saved file for its own.
async function saveAndKillInner(): Promise<void> {
  const { code, stderr } = await runInnerCli(["--snapshot"]);
  assertEquals([code, stderr], [0, ""]);
  await innerTmux(["kill-server"]);
  await new Promise((r) => setTimeout(r, 1100));
}

test("S86: answering n to the prompt leaves the running server alone", async () => {
  await setupServer();
  try {
    await setupInner();
    await innerTmux(["new-session", "-d", "-s", "saved", "-n", "old"]);
    await saveAndKillInner();
    await innerTmux(["new-session", "-d", "-s", "work", "-n", "keep"]);
    await innerTmux(["new-window", "-d", "-t", "work:", "-n", "keep2"]);

    const pane = await spawnRestore(["--restore"]);
    const screen = await waitFor(pane, (o) => o.includes(PICKER_KEYS));
    assertStringIncludes(screen, "old");
    assertStringIncludes(screen, "Replaces the running server: 2 windows");

    await sendKey(pane, "q");
    assertEquals(await paneExitCode(pane), 0);
    assertStringIncludes(await captureOutput(pane), "cancelled");
    assertEquals(
      (await innerTmux(["list-windows", "-a", "-F", "#{window_name}"]))
        .trim().split("\n"),
      ["keep", "keep2"],
    );
  } finally {
    await teardown();
  }
});

test("S87: --restore --list numbers generations and names an unreadable file", async () => {
  await setupServer();
  try {
    await setupInner();
    assertEquals(
      (await runInnerCli(["--restore", "--list"])).stdout,
      "no snapshots\n",
    );
    await innerTmux(["new-session", "-d", "-s", "saved", "-n", "old"]);
    await saveAndKillInner();
    const dir = await snapshotsDir();
    const [saved] = await readSnapshots();
    await writeFile(join(dir, `${Number.parseInt(saved) - 1}.json`), "broken");

    const { code, stdout } = await runInnerCli(["--restore", "--list"]);
    assertEquals(code, 0);
    const lines = stdout.trim().split("\n");
    assertEquals(lines.length, 2);
    assertStringIncludes(lines[0], "1 window, 0 agents");
    assertEquals(lines[1], " 2 unreadable");
  } finally {
    await teardown();
  }
});

test("S88: --restore refuses to run from a pane of the server it would kill", async () => {
  await setupServer();
  try {
    await setupInner();
    await innerTmux(["new-session", "-d", "-s", "saved", "-n", "old"]);
    await saveAndKillInner();
    await innerTmux(["new-session", "-d", "-s", "work", "-n", "keep"]);

    const pane = await spawnRestore(["--restore"], { server: "inner" });
    assertEquals(await paneExitCode(pane, innerTmux), 1);
    assertStringIncludes(
      await innerCapture(pane),
      "run this outside tmux",
    );
    assertEquals(
      (await innerTmux(["list-sessions", "-F", "#{session_name}"])).trim(),
      "work",
    );
  } finally {
    await teardown();
  }
});

test("S89: --snapshot writes nothing while a restore is under way", async () => {
  await setupServer();
  try {
    await setupInner();
    await innerTmux(["new-session", "-d", "-s", "work"]);
    // This test process stands in for a restore that is still running.
    const { stdout } = await run("ps", [
      "-o",
      "etime=",
      "-p",
      `${process.pid}`,
    ]);
    const start = Math.floor(Date.now() / 1000) - (parseEtime(stdout) ?? 0);
    await innerTmux(
      ["set-option", "-g", "@agentower_restoring", `${process.pid}:${start}`],
    );
    const { code, stderr } = await runInnerCli(["--snapshot"]);
    assertEquals(code, 0);
    assertStringIncludes(stderr, "skipped: a restore is in progress");
    assertEquals(await readSnapshots(), []);
  } finally {
    await teardown();
  }
});

test("S90: --snapshot keeps Japanese and the field separator with no locale", async () => {
  await setupServer();
  try {
    await setupInner();
    const dir = join(innerPaths().dir, "日本語の場所");
    await mkdir(dir);
    await innerTmux([
      "new-session",
      "-d",
      "-s",
      "作業",
      "-n",
      "窓",
      "-c",
      dir,
    ]);
    await createInnerAgentPane({
      target: "作業:",
      agent: "claude",
      sessionId: RESTORE_ID,
      cwd: dir,
      prompt: "再起動の相談",
    });
    const env = await innerEnv();
    for (const key of ["LANG", "LC_ALL", "LC_CTYPE", "TMUX"]) {
      assertEquals(env[key], undefined, key);
    }

    const { code, stderr } = await runInnerCli(["--snapshot"]);
    assertEquals([code, stderr], [0, ""]);
    const [name] = await readSnapshots();
    const saved = JSON.parse(
      await readFile(join(await snapshotsDir(), name), "utf8"),
    );
    const [session] = saved.sessions;
    assertEquals(session.name, "作業");
    assertEquals(session.windows[0].name, "窓");
    assertEquals(session.windows[0].panes[0].path, dir);
    assertEquals(
      session.windows[0].panes[1].agent.prompt,
      "再起動の相談",
    );
    assertEquals(
      (await shimCalls()).every((call) => call.startsWith("-u ")),
      true,
    );
  } finally {
    await teardown();
  }
});

test("S91: --restore without a terminal stops before touching the server", async () => {
  await setupServer();
  try {
    await setupInner();
    await innerTmux(["new-session", "-d", "-s", "saved", "-n", "old"]);
    await saveAndKillInner();
    await innerTmux(["new-session", "-d", "-s", "work", "-n", "keep"]);
    const { code, stderr } = await runInnerCli(["--restore"]);
    assertEquals(code, 1);
    assertStringIncludes(stderr, "the confirmation needs a terminal");
    assertEquals(
      (await innerTmux(["list-sessions", "-F", "#{session_name}"])).trim(),
      "work",
    );
  } finally {
    await teardown();
  }
});

async function waitForInnerClient(): Promise<void> {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const clients = await innerTmux(["list-clients", "-F", "#{client_name}"])
      .catch(() => "");
    if (clients.trim() !== "") return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("no client attached to the inner server");
}

// The picker's key row: on screen once the list is drawn and taking keys.
const PICKER_KEYS = " move";

// Enter asks, y answers; anything else would go back to the list.
async function confirmPicked(pane: string): Promise<void> {
  await sendKey(pane, "Enter");
  await waitFor(pane, (o) => o.includes("Restore generation"));
  await sendKey(pane, "y");
}

async function confirmRestore(pane: string): Promise<void> {
  await waitFor(pane, (o) => o.includes(PICKER_KEYS));
  await confirmPicked(pane);
}

async function restoreFromOuter(): Promise<string> {
  const pane = await spawnRestore(["--restore"]);
  await confirmRestore(pane);
  await waitForInnerClient();
  return pane;
}

// The height a client in an outer pane gives an inner window: the outer window
// less the inner status line, which tmux only subtracts once attached.
async function innerWindowHeight(): Promise<number> {
  const height = await tmux(["display", "-p", "#{window_height}"]);
  return Number(height.trim()) - 1;
}

// tmux resizes a window that is not current only when it is selected.
async function selectEveryWindow(): Promise<void> {
  const current = (await innerTmux(["display", "-p", "#{window_id}"])).trim();
  const windows = await innerTmux(["list-windows", "-a", "-F", "#{window_id}"]);
  for (const id of windows.trim().split("\n")) {
    await innerTmux(["select-window", "-t", id]);
  }
  await innerTmux(["select-window", "-t", current]);
}

const GEOMETRY = "#{window_index}|#{window_name}|#{pane_index}|#{pane_left}|" +
  "#{pane_top}|#{pane_width}|#{pane_height}|#{pane_current_path}";
const FOCUS = "#{window_index}|#{window_active}|#{window_zoomed_flag}|" +
  "#{pane_index}|#{pane_active}";

// tmux can resolve repeated pane_current_path fields against different foreground
// processes during shell startup. Reuse the checked value instead of reading twice.
async function paneList(format: string, read = innerTmux): Promise<string[]> {
  const deadline = Date.now() + 2000;
  let rows: string[][] = [];
  do {
    const out = await read([
      "list-panes",
      "-a",
      "-F",
      `#{pane_current_path}\x1f${
        format.replaceAll("#{pane_current_path}", "\x1e")
      }`,
    ]);
    rows = out.trimEnd().split("\n").map((line) => line.split("\x1f"));
    if (rows.every(([path]) => path !== "")) break;
    await new Promise((r) => setTimeout(r, 25));
  } while (Date.now() < deadline);
  return rows.map(([path, ...rest]) =>
    rest.join("\x1f").replaceAll("\x1e", () => path)
  );
}

test("S_PATH_CAPTURE: repeated cwd fields reuse one foreground-process observation", async () => {
  const rows = await paneList("geometry|#{pane_current_path}", async (args) => {
    let reads = 0;
    return args.at(-1)!.replaceAll(
      "#{pane_current_path}",
      () => reads++ === 0 ? "/ready" : "",
    );
  });
  assertEquals(rows, ["geometry|/ready"]);
});

async function makeDirs(names: string[]): Promise<string[]> {
  const paths = names.map((name) => join(innerPaths().dir, name));
  await Promise.all(paths.map((path) => mkdir(path)));
  return paths;
}

test("S92: --restore brings back layout, names, paths and focus, then takes input", async () => {
  await setupServer({ cols: 200, rows: 50 });
  try {
    await setupInner();
    const [a, b, c, d, e] = await makeDirs(["a#b;", "b", "c", "d", "e"]);
    const height = String(await innerWindowHeight());
    await innerTmux([
      "new-session",
      "-d",
      "-s",
      "main",
      "-n",
      "build##1\\;",
      "-x",
      "200",
      "-y",
      height,
      "-c",
      a.replace("#", "##").replace(/;$/, () => "\\;"),
    ]);
    await innerTmux(["split-window", "-h", "-t", "main:1.0", "-c", b]);
    await innerTmux(["split-window", "-v", "-t", "main:1.0", "-c", c]);
    await innerTmux(["split-window", "-v", "-t", "main:1.2", "-c", d]);
    await innerTmux(["select-pane", "-t", "main:1.2"]);
    await innerTmux(["new-window", "-t", "main:", "-n", "zoomed", "-c", e]);
    await innerTmux(["split-window", "-t", "main:2", "-c", e]);
    await innerTmux(["resize-pane", "-Z", "-t", "main:2.1"]);
    const geometry = await paneList(GEOMETRY);
    const focus = await paneList(FOCUS);
    assertEquals(geometry.length, 6);
    await saveAndKillInner();

    const pane = await restoreFromOuter();

    await selectEveryWindow();
    assertEquals(await paneList(FOCUS), focus);
    await innerTmux(["resize-pane", "-Z", "-t", "main:2.1"]);
    const restored = await paneList(GEOMETRY);
    await innerTmux(["resize-pane", "-Z", "-t", "main:2.1"]);
    const unzoom = (lines: string[]) =>
      lines.filter((line) => !line.startsWith("2|"));
    assertEquals(unzoom(restored), unzoom(geometry));
    assertEquals(restored.filter((l) => l.startsWith("2|")).length, 2);
    assertEquals(
      (await innerTmux(["list-windows", "-F", "#{window_name}"])).trim()
        .split("\n"),
      ["build#1;", "zoomed"],
    );

    const calls = await shimCalls();
    assertEquals(calls.every((call) => call.startsWith("-u ")), true);
    assertEquals(calls.some((c) => c.startsWith("-u attach-session")), true);

    await tmux(["send-keys", "-t", pane, "-l", "echo typed-after-attach"]);
    await sendKey(pane, "Enter");
    await waitFor(pane, (o) => o.includes("\ntyped-after-attach"));
  } finally {
    await teardown();
  }
});

test("S93: restored windows follow the terminal's size", async () => {
  await setupServer({ cols: 200, rows: 50 });
  try {
    await setupInner();
    await innerTmux(["new-session", "-d", "-s", "main", "-n", "one"]);
    await innerTmux(["split-window", "-h", "-t", "main:1"]);
    await innerTmux(["new-window", "-d", "-t", "main:", "-n", "two"]);
    await saveAndKillInner();

    const pane = await restoreFromOuter();
    await tmux(["resize-window", "-t", pane, "-x", "120", "-y", "40"]);
    const deadline = Date.now() + 2000;
    let sizes: string[] = [];
    while (Date.now() < deadline) {
      await selectEveryWindow();
      sizes = (await innerTmux([
        "list-windows",
        "-F",
        "#{window_width} #{window-size}",
      ])).trim().split("\n");
      if (sizes.every((s) => s === "120 latest")) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assertEquals(sizes, ["120 latest", "120 latest"]);
  } finally {
    await teardown();
  }
});

test("S94: a 24-line window of 12 panes keeps its panes in order", async () => {
  await setupServer({ cols: 200, rows: 50 });
  try {
    await setupInner();
    const dirs = await makeDirs(
      Array.from({ length: 12 }, (_, i) => `p${i}`),
    );
    let last = (await innerTmux([
      "new-session",
      "-d",
      "-P",
      "-F",
      "#{pane_id}",
      "-s",
      "main",
      "-x",
      "80",
      "-y",
      "24",
      "-c",
      dirs[0],
    ])).trim();
    for (const dir of dirs.slice(1)) {
      last = (await innerTmux([
        "split-window",
        "-P",
        "-F",
        "#{pane_id}",
        "-t",
        last,
        "-c",
        dir,
      ])).trim();
      await innerTmux(["select-layout", "-t", last, "tiled"]);
    }
    await saveAndKillInner();

    await restoreFromOuter();
    assertEquals(await paneList("#{pane_current_path}"), dirs);
  } finally {
    await teardown();
  }
});

for (
  const [name, indexes] of [
    ["S95: window numbers with gaps", [1, 3, 7]],
    ["S96: a window numbered below base-index", [0, 1]],
  ] as const
) {
  test(`${name} come back exactly`, async () => {
    await setupServer({ cols: 200, rows: 50 });
    try {
      await setupInner();
      await innerTmux(["new-session", "-d", "-s", "main", "-n", "w0"]);
      const created = [...indexes];
      if (created[0] === 1) created.shift();
      for (const index of created.filter((i) => i !== 1)) {
        await innerTmux([
          "new-window",
          "-d",
          "-t",
          `main:${index}`,
          "-n",
          `w${index}`,
        ]);
      }
      const before = await innerTmux([
        "list-windows",
        "-F",
        "#{window_index}:#{window_name}",
      ]);
      assertEquals(
        before.trim().split("\n").map((l) => Number(l.split(":")[0])),
        [...indexes],
      );
      await saveAndKillInner();

      await restoreFromOuter();
      assertEquals(
        await innerTmux([
          "list-windows",
          "-F",
          "#{window_index}:#{window_name}",
        ]),
        before,
      );
    } finally {
      await teardown();
    }
  });
}

test("S97: each agent resumes in its directory with its id and label", async () => {
  await setupServer({ cols: 200, rows: 50 });
  try {
    await setupInner();
    const [a, b, c] = await makeDirs(["a", "b", "c"]);
    await innerTmux([
      "new-session",
      "-d",
      "-s",
      "main",
      "-x",
      "200",
      "-y",
      "48",
    ]);
    const panes = [
      { agent: "claude", id: RESTORE_ID, cwd: a },
      {
        agent: "codex",
        id: "11111111-1111-4111-8111-111111111111",
        cwd: b,
      },
      { agent: "opencode", id: "ses_abc123", cwd: c },
    ] as const;
    for (const { agent, id, cwd } of panes) {
      await createInnerAgentPane({
        target: "main:",
        agent,
        sessionId: id,
        cwd,
        userLabel: "parked",
      });
    }
    await saveAndKillInner();
    const [saved] = await readSnapshots();

    const pane = await spawnRestore(["--restore"]);
    const prompt = await waitFor(pane, (o) => o.includes(PICKER_KEYS));
    assertStringIncludes(prompt, "1 window ");
    assertStringIncludes(prompt, "3 agents");
    await confirmPicked(pane);
    await waitForInnerClient();

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && (await agentCalls()).length < 3) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assertEquals((await agentCalls()).toSorted(), [
      `claude|${a}|--resume ${RESTORE_ID}`,
      `codex|${b}|resume ${panes[1].id}`,
      `opencode|${c}|--session ses_abc123`,
    ]);
    const tags = await paneList(
      "#{@pane_agent}|#{@pane_session_id}|#{@pane_user_label}|#{@pane_user_label_session}",
    );
    assertEquals(tags.filter((t) => t !== "|||").toSorted(), [
      `claude|${RESTORE_ID}|parked|${RESTORE_ID}`,
      `codex|${panes[1].id}|parked|${panes[1].id}`,
      `opencode|ses_abc123|parked|ses_abc123`,
    ]);
    assertEquals(
      (await innerTmux(["show-options", "-gqv", "@agentower_restoring"]))
        .trim(),
      "",
    );
    assertEquals((await readSnapshots()).includes(saved), true);
  } finally {
    await teardown();
  }
});

test("S98: a vanished directory leaves the resume command unsent", async () => {
  await setupServer({ cols: 200, rows: 50 });
  try {
    await setupInner();
    const [gone] = await makeDirs(["gone"]);
    await innerTmux([
      "new-session",
      "-d",
      "-s",
      "main",
      "-x",
      "200",
      "-y",
      "48",
    ]);
    await createInnerAgentPane({
      target: "main:",
      agent: "claude",
      sessionId: RESTORE_ID,
      cwd: gone,
    });
    await saveAndKillInner();
    await rm(gone, { recursive: true });

    const pane = await spawnRestore(["--restore"]);
    const prompt = await waitFor(pane, (o) => o.includes(PICKER_KEYS));
    assertStringIncludes(prompt, ".1  ");
    assertStringIncludes(prompt, "is gone");
    await confirmPicked(pane);
    await waitForInnerClient();

    const [, resumed] = await paneList("#{pane_id}");
    const typed = `claude --resume ${RESTORE_ID}`;
    const deadline = Date.now() + 5000;
    let lastLine = "";
    while (Date.now() < deadline && !lastLine.endsWith(typed)) {
      const lines = (await innerCapture(resumed)).trimEnd().split("\n");
      lastLine = lines[lines.length - 1];
      await new Promise((r) => setTimeout(r, 50));
    }
    assertEquals(lastLine.endsWith(typed), true, lastLine);
    assertEquals(await agentCalls(), []);
    assertEquals(
      (await paneList("#{pane_current_path}"))[1],
      await realpath(await sandboxHomePath()),
    );
  } finally {
    await teardown();
  }
});

test("S102: a directory that became a file, or sits under one, counts as gone", async () => {
  await setupServer({ cols: 200, rows: 50 });
  try {
    await setupInner();
    const [a, b] = await makeDirs(["a", "b"]);
    const nested = join(b, "nested");
    await mkdir(nested);
    await innerTmux([
      "new-session",
      "-d",
      "-s",
      "main",
      "-x",
      "200",
      "-y",
      "48",
    ]);
    await createInnerAgentPane({
      target: "main:",
      agent: "claude",
      sessionId: RESTORE_ID,
      cwd: a,
    });
    await createInnerAgentPane({
      target: "main:",
      agent: "codex",
      sessionId: "11111111-1111-4111-8111-111111111111",
      cwd: nested,
    });
    await saveAndKillInner();
    await rm(a, { recursive: true });
    await rm(b, { recursive: true });
    await writeFile(a, "");
    await writeFile(b, "");

    const pane = await spawnRestore(["--restore"]);
    const prompt = await waitFor(pane, (o) => o.includes(PICKER_KEYS));
    assertStringIncludes(prompt, `${a}  is gone`);
    assertStringIncludes(prompt, `${nested}  is gone`);
    await confirmPicked(pane);
    await waitForInnerClient();

    const home = await realpath(await sandboxHomePath());
    assertEquals(
      (await paneList("#{pane_current_path}")).filter((p) => p === home).length,
      2,
    );
    assertEquals(await agentCalls(), []);
  } finally {
    await teardown();
  }
});

test("S99: a plain command is listed but not started again", async () => {
  await setupServer({ cols: 200, rows: 50 });
  try {
    await setupInner();
    await innerTmux([
      "new-session",
      "-d",
      "-s",
      "main",
      "-n",
      "srv",
      "sleep",
      "99999",
    ]);
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const [command] = await paneList("#{pane_current_command}");
      if (command === "sleep") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    await saveAndKillInner();

    const pane = await spawnRestore(["--restore"]);
    const prompt = await waitFor(pane, (o) => o.includes(PICKER_KEYS));
    assertStringIncludes(prompt, "sleep");
    await confirmPicked(pane);
    await waitForInnerClient();
    const [restored] = await paneList("#{pane_current_command}");
    assertEquals(restored.includes("sleep"), false, restored);
  } finally {
    await teardown();
  }
});

async function breakSavedLayout(): Promise<string> {
  const dir = await snapshotsDir();
  const [name] = await readSnapshots();
  const file = join(dir, name);
  const saved = JSON.parse(await readFile(file, "utf8"));
  saved.sessions[0].windows[0].layout = "bogus";
  await writeFile(file, JSON.stringify(saved));
  return name;
}

// The number --restore gives a saved file: newest first, without the running
// server's own file.
async function generationOf(file: string): Promise<number> {
  const current = (await innerTmux(["display", "-p", "#{start_time}"])).trim();
  const names = (await readSnapshots())
    .filter((name) => name !== `${current}.json`)
    .toSorted((a, b) => Number.parseInt(b, 10) - Number.parseInt(a, 10));
  return names.indexOf(file) + 1;
}

test("S100: a failed restore's server is saved again, and the retry follows the file", async () => {
  await setupServer({ cols: 200, rows: 50 });
  try {
    await setupInner();
    await innerTmux(["new-session", "-d", "-s", "main", "-n", "two-panes"]);
    await innerTmux(["split-window", "-t", "main:"]);
    await saveAndKillInner();
    const target = await breakSavedLayout();
    const pane = await spawnRestore(["--restore"]);
    await confirmRestore(pane);
    assertEquals(await paneExitCode(pane), 1);
    const failed = await waitFor(pane, (o) => o.includes("invalid layout"));
    assertStringIncludes(failed, "agentower --restore 1");
    assertEquals(await generationOf(target), 1);
    assertEquals(
      (await shimCalls()).some((c) => c.includes("attach-session")),
      false,
    );
    const flag = await innerTmux([
      "show-options",
      "-gqv",
      "@agentower_restoring",
    ]);
    assertEquals(/^\d+:\d+$/.test(flag.trim()), true);

    // Ten older files make one too many: pruning now would delete one of them.
    const dir = await snapshotsDir();
    for (let i = 0; i < 10; i++) {
      await writeFile(join(dir, `${1000000000 + i}.json`), "{}");
    }
    assertEquals((await runInnerCli(["--snapshot"])).code, 0);
    assertEquals((await readSnapshots()).length, 12);
    await new Promise((r) => setTimeout(r, 1100));

    const retry = await spawnRestore(["--restore", "1"]);
    const prompt = await waitFor(retry, (o) => o.includes(PICKER_KEYS));
    assertStringIncludes(prompt, "two-panes");
    await confirmPicked(retry);
    assertEquals(await paneExitCode(retry), 1);
    const again = await waitFor(retry, (o) => o.includes("invalid layout"));
    assertEquals(await generationOf(target), 2);
    assertStringIncludes(again, "agentower --restore 2");
  } finally {
    await teardown();
  }
});

test("S101: every replaced server is saved and each retry names the shifted generation", async () => {
  await setupServer({ cols: 200, rows: 50 });
  try {
    await setupInner();
    await innerTmux(["new-session", "-d", "-s", "main", "-n", "broken"]);
    await innerTmux(["split-window", "-t", "main:"]);
    await saveAndKillInner();
    const target = await breakSavedLayout();
    await innerTmux(["new-session", "-d", "-s", "work", "-n", "replaced"]);
    await new Promise((r) => setTimeout(r, 1100));

    const pane = await spawnRestore(["--restore"]);
    await confirmRestore(pane);
    assertEquals(await paneExitCode(pane), 1);
    const failed = await waitFor(pane, (o) => o.includes("invalid layout"));
    assertEquals(await generationOf(target), 2);
    assertStringIncludes(failed, "agentower --restore 2");
    assertEquals((await readSnapshots()).length, 2);
    await new Promise((r) => setTimeout(r, 1100));

    const retry = await spawnRestore(["--restore", "2"]);
    const prompt = await waitFor(retry, (o) => o.includes(PICKER_KEYS));
    assertStringIncludes(prompt, "broken");
    await confirmPicked(retry);
    assertEquals(await paneExitCode(retry), 1);
    const again = await waitFor(retry, (o) => o.includes("invalid layout"));
    assertEquals(await generationOf(target), 3);
    assertStringIncludes(again, "agentower --restore 3");
    assertEquals((await readSnapshots()).length, 3);

    const replaced = await spawnRestore(["--restore", "2"]);
    const work = await waitFor(replaced, (o) => o.includes(PICKER_KEYS));
    assertStringIncludes(work, "replaced");
    await sendKey(replaced, "q");
    assertEquals(await paneExitCode(replaced), 0);
  } finally {
    await teardown();
  }
});

const SPLIT_GEOMETRY = "#{pane_floating_flag}|" + GEOMETRY;

test("S104: floating panes are left out and the splits come back in their layout", async () => {
  await setupServer({ cols: 200, rows: 50 });
  try {
    await setupInner();
    const height = String(await innerWindowHeight());
    await innerTmux(
      [
        "new-session",
        "-d",
        "-s",
        "main",
        "-n",
        "plain",
        "-x",
        "200",
        "-y",
        height,
      ],
    );
    await innerTmux(["split-window", "-t", "main:1"]);
    await innerTmux(["new-pane", "-d", "-t", "main:1"]);
    await innerTmux(["new-window", "-t", "main:", "-n", "zoomed"]);
    await innerTmux(["split-window", "-h", "-t", "main:2"]);
    await innerTmux(["new-pane", "-d", "-t", "main:2"]);
    const all = await paneList(SPLIT_GEOMETRY);
    const splits = all.filter((row) => row.startsWith("0|"));
    assertEquals([all.length, splits.length], [6, 4]);
    // While zoomed, tmux reports every pane of the window as not floating.
    await innerTmux(["resize-pane", "-Z", "-t", "main:2.0"]);
    await saveAndKillInner();

    await restoreFromOuter();

    await selectEveryWindow();
    await innerTmux(["resize-pane", "-Z", "-t", "main:2.0"]);
    assertEquals(await paneList(SPLIT_GEOMETRY), splits);
  } finally {
    await teardown();
  }
});

test("S105: a name with a backslash or a style comes back as it was", async () => {
  await setupServer({ cols: 200, rows: 50 });
  try {
    await setupInner();
    const [styled] = await makeDirs(["d#[d]"]);
    const [session, window] = (await innerTmux(
      [
        "new-session",
        "-d",
        "-s",
        "se\\ss#[s]",
        "-n",
        "a\\b#[b]",
        "-c",
        styled,
        "-P",
        "-F",
        "#{session_id} #{window_id}",
      ],
    )).trim().split(" ");
    const second = (await innerTmux([
      "new-window",
      "-d",
      "-t",
      `${session}:`,
      "-n",
      "##[b]x",
      "-P",
      "-F",
      "#{window_id}",
    ])).trim();
    for (const id of [window, second]) {
      await innerTmux([
        "set-option",
        "-w",
        "-t",
        id,
        "automatic-rename",
        "off",
      ]);
    }
    const names = "#{session_name}|#{window_name}";
    const before = await innerTmux(["list-windows", "-a", "-F", names]);
    assertEquals(before.trim().split("\n"), [
      "se\\\\ss#[s]|a\\\\b#[b]",
      "se\\\\ss#[s]|##[b]x",
    ]);
    const paths = await paneList("#{window_name}|#{pane_current_path}");
    await saveAndKillInner();

    await restoreFromOuter();

    assertEquals(await innerTmux(["list-windows", "-a", "-F", names]), before);
    assertEquals(
      await paneList("#{window_name}|#{pane_current_path}"),
      paths,
    );
  } finally {
    await teardown();
  }
});

// The file a popup writes when its command ends, or null once the deadline
// passes: a prompt left open would otherwise hang the test past its teardown.
async function readWhenWritten(path: string): Promise<string | null> {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const text = await readFile(path, "utf8").catch(() => "");
    if (text !== "") return text.trim();
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

test("S106: --restore refuses to run from a popup of the server it would kill", async () => {
  await setupServer({ cols: 200, rows: 50 });
  try {
    await setupInner();
    await innerTmux(["new-session", "-d", "-s", "saved", "-n", "old"]);
    await saveAndKillInner();
    await innerTmux(["new-session", "-d", "-s", "work", "-n", "keep"]);
    await attachInnerClient();
    await waitForInnerClient();
    const out = join(innerPaths().dir, "popup.out");
    const code = join(innerPaths().dir, "popup.code");

    await spawnInnerPopup(["--restore"], { out, code });

    assertEquals(await readWhenWritten(code), "1");
    assertStringIncludes(
      await readFile(out, "utf8"),
      "run this outside tmux",
    );
    assertEquals(
      (await innerTmux(["list-sessions", "-F", "#{session_name}"])).trim(),
      "work",
    );
  } finally {
    await teardown();
  }
});

// ---- Sidebar mode (--sidebar) ----
//
// The WezTerm sidebar: 48 columns, stays open after a jump, two content rows
// per pane (`repo(worktree) · branch`, then the task), the preview closed until
// `p`, and the stacked Usage card. At 48×60 with no scrolling, card 0 spans
// rows 1-4 and card 1 rows 5-8, each with its content on the middle two.

const SIDEBAR = { cols: 48, rows: 60 };
const SIDEBAR_CARD_1 = { x: 4, y: 6 };

// The marked rows of the selected sidebar card are the top padding, the
// location, the task, and the bottom padding; the task names the pane.
const sidebarSelectedIncludes = (task: string) => (out: string) =>
  (out.split("\n").filter((l) => l.includes("▌"))[2] ?? "").includes(task);

async function setContextPct(pane: string, pct: number): Promise<void> {
  await tmux([
    "set-option",
    "-p",
    "-t",
    pane,
    "@pane_context_used_pct",
    String(pct),
  ]);
}

async function writeSidebarUsage(): Promise<void> {
  await writeUsageFixture("claude", [
    { label: "5h", usedPct: 42, resetsInSec: 6450 },
    { label: "7d", usedPct: 13, resetsInSec: 500000 },
  ]);
  await writeUsageFixture("codex", [
    { label: "7d", usedPct: 81, resetsInSec: 400000 },
  ]);
}

// The preview frame's top edge carries the selected pane's location.
const previewOpen = (out: string) =>
  out.split("\n").some((l) => /^╭─ (?!Usage)/.test(l));

test("S107: sidebar rows show repo(worktree) · branch, the task, and no preview", async () => {
  await setupServer(SIDEBAR);
  const root = await mkdtemp("/tmp/agentower-git-");
  try {
    await mkdir(`${root}/proj`, { recursive: true });
    await git(`${root}/proj`, "init", "-q", "-b", "main");
    await git(`${root}/proj`, "commit", "-q", "--allow-empty", "-m", "init");
    await git(
      `${root}/proj`,
      "worktree",
      "add",
      "-q",
      "-b",
      "feature",
      `${root}/proj-wt`,
    );
    await writeSidebarUsage();
    await createClaudePane({
      status: "running",
      prompt: "main-task-S107",
      cwd: `${root}/proj`,
    });
    await createClaudePane({
      status: "idle",
      prompt: "wt-task-S107",
      cwd: `${root}/proj-wt`,
    });
    const agentower = await spawnAgentower({ args: ["--sidebar"] });
    const out = await waitFor(
      agentower,
      (o) => o.includes("proj(proj-wt) · feature"),
    );

    const lines = out.split("\n");
    const wt = lines.findIndex((l) => l.includes("proj(proj-wt) · feature"));
    assertStringIncludes(lines[wt + 1], "wt-task-S107");
    assertStringIncludes(out, "proj · main");
    assertFalse(previewOpen(out), `preview drawn before p:\n${out}`);
    // The compact hint bar fits every key in 48 columns.
    assertStringIncludes(
      out,
      "n wait w filter f free m label p preview a auto",
    );
    // Sidebar Usage: one row per agent, the 7d bar then the 5h numbers.
    assertStringIncludes(out, "│ claude ━");
    assertStringIncludes(out, "│ codex  ━");
    assertEquals(lines.filter((l) => / 5h /.test(l)).length, 2);
    for (const l of lines.filter((l) => l.trim() !== "")) {
      assertEquals(stringCells(l.trimEnd()) <= SIDEBAR.cols, true, l);
    }

    await sendKey(agentower, "q");
    await waitForExit();
  } finally {
    await teardown();
    await rm(root, { recursive: true }).catch(() => {});
  }
});

test("S108: sidebar p opens the preview with agent · reason · % on its bottom edge", async () => {
  await setupServer(SIDEBAR);
  try {
    await writeSidebarUsage();
    const pane = await createClaudePane({
      status: "waiting",
      waitReason: "permission",
      prompt: "row-S108",
    });
    await setContextPct(pane, 34);
    const agentower = await spawnAgentower({ args: ["--sidebar"] });
    await waitFor(agentower, (o) => o.includes("row-S108"));

    await sendKey(agentower, "p");
    // The footer too: tmux can capture a frame Ink is still writing, whose
    // top edge is drawn and whose bottom edge is not yet.
    const opened = await waitFor(
      agentower,
      (o) => previewOpen(o) && o.includes("claude · permission · 34%"),
    );
    const footer = opened.split("\n").find((l) =>
      l.includes("claude · permission · 34%")
    );
    if (footer === undefined) throw new Error(`no preview footer:\n${opened}`);
    assertEquals(footer.trimEnd().endsWith(" ─╯"), true, footer);
    assertEquals(footer.startsWith("╰"), true, footer);
    assertEquals(stringCells(footer.trimEnd()), SIDEBAR.cols);
    // The Usage card stays under the preview.
    assertStringIncludes(opened, "╭─ Usage");

    await sendKey(agentower, "p");
    await waitFor(agentower, (o) => !previewOpen(o));

    await sendKey(agentower, "Escape");
    await new Promise((r) => setTimeout(r, 1000));
    assertEquals(await windowAlive(), true);
    await sendKey(agentower, "q");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S109: sidebar Enter and a click on the selected card jump and stay open", async () => {
  await setupServer(SIDEBAR);
  try {
    const paneA = await createClaudePane({
      status: "running",
      prompt: "row-a-S109",
    });
    const paneB = await createClaudePane({
      status: "running",
      prompt: "row-b-S109",
    });
    await createAwaySession();
    const { clientName } = await attachClient("away");
    const agentower = await spawnAgentower({ args: ["--sidebar"] });
    await waitFor(agentower, sidebarSelectedIncludes("row-a-S109"));

    await sendKey(agentower, "Enter");
    assertEquals(await waitForClientPane(clientName, paneA), {
      session: "test",
      pane: paneA,
    });
    assertEquals(await windowAlive(), true);

    await sendClick(agentower, 0, SIDEBAR_CARD_1);
    await waitFor(agentower, sidebarSelectedIncludes("row-b-S109"));
    await sendClick(agentower, 0, SIDEBAR_CARD_1);
    assertEquals(await waitForClientPane(clientName, paneB), {
      session: "test",
      pane: paneB,
    });
    assertEquals(await windowAlive(), true);

    await sendKey(agentower, "q");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S110: sidebar without usage files draws no Usage card", async () => {
  await setupServer(SIDEBAR);
  try {
    await createClaudePane({ status: "running", prompt: "row-S110" });
    const agentower = await spawnAgentower({ args: ["--sidebar"] });
    const out = await waitFor(agentower, (o) => o.includes("row-S110"));
    assertFalse(out.includes("Usage"), out);
    assertFalse(previewOpen(out), out);

    await sendKey(agentower, "q");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// What the client shows, the way a user lands there: switch-client alone
// leaves the session on whichever window it last had current.
async function showOnClient(clientName: string, pane: string): Promise<void> {
  await tmux(["switch-client", "-c", clientName, "-t", pane]);
  await tmux(["select-window", "-t", pane]);
  await tmux(["select-pane", "-t", pane]);
  assertEquals((await waitForClientPane(clientName, pane)).pane, pane);
}

test("S114: sidebar follows the client beside it, and keeps a k until that client moves", async () => {
  await setupServer(SIDEBAR);
  try {
    const paneA = await createClaudePane({
      status: "running",
      prompt: "row-a-S114",
    });
    const paneB = await createClaudePane({
      status: "running",
      prompt: "row-b-S114",
    });
    const paneC = await createClaudePane({
      status: "running",
      prompt: "row-c-S114",
    });
    await createAwaySession();
    const { clientName } = await attachClient("away");
    const clientTty = (await tmux([
      "display-message",
      "-c",
      clientName,
      "-p",
      "#{client_tty}",
    ])).trim();
    await showOnClient(clientName, paneB);
    const agentower = await spawnAgentower({
      args: ["--sidebar"],
      env: { AGENTOWER_CLIENT_TTY: clientTty },
    });
    await waitFor(agentower, sidebarSelectedIncludes("row-b-S114"));

    await showOnClient(clientName, paneC);
    await waitFor(agentower, sidebarSelectedIncludes("row-c-S114"));

    await sendKey(agentower, "k");
    await waitFor(agentower, sidebarSelectedIncludes("row-b-S114"));
    await new Promise((r) => setTimeout(r, 2500));
    const kept = await captureOutput(agentower);
    assertEquals(sidebarSelectedIncludes("row-b-S114")(kept), true, kept);

    await showOnClient(clientName, paneA);
    await waitFor(agentower, sidebarSelectedIncludes("row-a-S114"));

    await tmux(["switch-client", "-c", clientName, "-t", "away"]);
    await new Promise((r) => setTimeout(r, 2500));
    const away = await captureOutput(agentower);
    assertEquals(sidebarSelectedIncludes("row-a-S114")(away), true, away);

    // Back from the shell session to the pane last followed is a change too.
    await sendKey(agentower, "j");
    await waitFor(agentower, sidebarSelectedIncludes("row-b-S114"));
    await showOnClient(clientName, paneA);
    await waitFor(agentower, sidebarSelectedIncludes("row-a-S114"));

    // So is the client's pane coming back into the list, as when its agent
    // restarts, though the client never moved.
    await sendKey(agentower, "j");
    await waitFor(agentower, sidebarSelectedIncludes("row-b-S114"));
    await tmux(["set-option", "-p", "-u", "-t", paneA, "@pane_agent"]);
    await waitFor(agentower, (o) => !o.includes("row-a-S114"));
    await tmux(["set-option", "-p", "-t", paneA, "@pane_agent", "claude"]);
    await waitFor(agentower, sidebarSelectedIncludes("row-a-S114"));

    await sendKey(agentower, "q");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// ---- the popup's last p across popups ----

async function previewOption(): Promise<string> {
  return (await tmux(["show-options", "-gqv", "@agentower_preview"])).trim();
}

test("S111: a reopened popup keeps the preview as the last p left it", async () => {
  await setupServer({ cols: 200, rows: 50 });
  try {
    const long = "x".repeat(200);
    await createClaudePane({ status: "idle", prompt: `keep-row-a-${long}` });
    await createClaudePane({ status: "idle", prompt: `keep-row-b-${long}` });
    // Same predicates as S85: splitLayout gives the list 120 of 200 columns.
    const narrow = (o: string) =>
      o.includes("╭") &&
      listColumn(o).every((l) => stringCells(l.trimEnd()) <= 120);
    const wide = (o: string) =>
      o.includes("keep-row-a") && !o.includes("╭") &&
      o.split("\n").some((l) => stringCells(l.trimEnd()) > 120);

    let agentower = await spawnAgentower();
    await waitFor(agentower, narrow);
    assertEquals(await previewOption(), "");
    await sendKey(agentower, "p");
    await waitFor(agentower, wide);
    await sendKey(agentower, "Escape");
    await waitForExit();

    agentower = await spawnAgentower();
    await waitFor(agentower, wide);
    assertEquals(await previewOption(), "off");
    await sendKey(agentower, "p");
    await waitFor(agentower, narrow);
    await sendKey(agentower, "Escape");
    await waitForExit();

    agentower = await spawnAgentower();
    await waitFor(agentower, narrow);
    assertEquals(await previewOption(), "on");
    // Escape straight after p, with no frame in between, still leaves it.
    await sendKey(agentower, "p");
    await sendKey(agentower, "Escape");
    await waitForExit();
    assertEquals(await previewOption(), "off");
  } finally {
    await teardown();
  }
});

test("S112: a saved open preview beats the short popup's default, not the sidebar's", async () => {
  await setupServer({ cols: 121, rows: 23 });
  try {
    for (let i = 0; i < 10; i++) {
      await createClaudePane({ status: "idle", prompt: `saved-row-${i}` });
    }
    await writeUsageFixture("claude", [
      { label: "5h", usedPct: 42, resetsInSec: 6420 },
    ]);
    let agentower = await spawnAgentower();
    await waitFor(agentower, (o) => footerLines(o).length === 1);
    await sendKey(agentower, "p");
    await waitFor(agentower, (o) => cardTitles(o).length === 2);
    await sendKey(agentower, "Escape");
    await waitForExit();

    // S84's popup starts with only the Usage card; the saved "on" opens it.
    agentower = await spawnAgentower();
    await waitFor(agentower, (o) => cardTitles(o).length === 2);
    assertEquals(await previewOption(), "on");
    await sendKey(agentower, "Escape");
    await waitForExit();

    agentower = await spawnAgentower({ args: ["--sidebar"] });
    const out = await waitFor(agentower, (o) => o.includes("saved-row-0"));
    assertFalse(previewOpen(out), out);
    await sendKey(agentower, "p");
    await waitFor(agentower, previewOpen);
    await sendKey(agentower, "p");
    await waitFor(agentower, (o) => !previewOpen(o));
    await sendKey(agentower, "q");
    await waitForExit();
    assertEquals(await previewOption(), "on");
  } finally {
    await teardown();
  }
});

test("S116: the picker restores the generation chosen with j, after a step back", async () => {
  await setupServer();
  try {
    await setupInner();
    await innerTmux(["new-session", "-d", "-s", "old", "-n", "first"]);
    await saveAndKillInner();
    await innerTmux(["new-session", "-d", "-s", "new", "-n", "second"]);
    await saveAndKillInner();

    const pane = await spawnRestore(["--restore"]);
    const newest = await waitFor(pane, (o) => o.includes(PICKER_KEYS));
    assertStringIncludes(newest, "Generation 1");
    assertStringIncludes(newest, "second");
    await sendKey(pane, "j");
    const older = await waitFor(pane, (o) => o.includes("Generation 2"));
    assertStringIncludes(older, "first");
    await sendKey(pane, "Enter");
    await waitFor(pane, (o) => o.includes("Restore generation 2?"));
    await sendKey(pane, "x");
    await waitFor(pane, (o) => !o.includes("Restore generation"));
    await confirmPicked(pane);
    await waitForInnerClient();
    assertEquals(
      (await innerTmux(["list-windows", "-a", "-F", "#{window_name}"])).trim(),
      "first",
    );
  } finally {
    await teardown();
  }
});

test("S117: a pane waiting on background work stays run; a lapsed shell wait reads as waiting", async () => {
  await setupServer();
  try {
    const now = Math.floor(Date.now() / 1000);
    await createClaudePane({
      status: "running",
      prompt: "bg-live-S117",
      lastTool: "Bash",
      background: "agent 1 · shell 1",
    });
    await createClaudePane({
      status: "running",
      prompt: "bg-lapsed-S117",
      lastTool: "Bash",
      lastActivityAtSec: now - 3700,
      background: "shell 1",
      backgroundUntilSec: now - 100,
    });
    const agentower = await spawnAgentower();
    const out = await captureOutput(agentower);
    const lines = listColumn(out);
    const live = lines.findIndex((line) => line.includes("bg-live-S117"));
    assertEquals(live >= 0, true, out);
    assertStringIncludes(lines[live], "run");
    assertStringIncludes(lines[live + 1], "bg: agent 1 · shell 1");
    const lapsed = lines.findIndex((line) => line.includes("bg-lapsed-S117"));
    assertEquals(lapsed >= 0, true, out);
    assertStringIncludes(lines[lapsed], "wait");
    assertStringIncludes(lines[lapsed + 1], "idle prompt");
    assertFalse(lines[lapsed + 1].includes("bg:"));
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// S118: Ink rewrites only the lines that changed since its last frame, so a
// cell the terminal changed behind it stays wrong until a full repaint. The
// bytes written to the pane's tty stand in for the rewrap a narrowed WezTerm
// pane does. They go on a blank row no tick rewrites, and the resize widens
// the window, because Ink erases its own frame on a narrowing one.
test("S118: sidebar repaints a dirtied screen on Ctrl+L and after a resize", async () => {
  await setupServer(SIDEBAR);
  try {
    await createClaudePane({ status: "idle", prompt: "task-S118" });
    const agentower = await spawnAgentower({ args: ["--sidebar"] });
    await waitFor(agentower, (o) => o.includes("task-S118"));
    const tty = (await tmux([
      "display-message",
      "-p",
      "-t",
      agentower,
      "#{pane_tty}",
    ])).trim();
    const dirty = async () => {
      await writeFile(tty, "\x1b[30;1HDIRTY-S118");
      await waitFor(agentower, (o) => o.includes("DIRTY-S118"));
    };
    const clean = (o: string) =>
      !o.includes("DIRTY-S118") && o.includes("task-S118");

    await dirty();
    await sendKey(agentower, "C-l");
    await waitFor(agentower, clean);

    await dirty();
    await tmux(["resize-window", "-t", agentower, "-x", "56", "-y", "60"]);
    await waitFor(agentower, clean);

    await sendKey(agentower, "q");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// The auto-cycle's countdown pill, as on the hint bar.
const autoPill = (out: string) => /\bauto [1-5]s\b/.test(out);
// One five-second step and the time to see it drawn.
const AUTO_STEP_WAIT_MS = 7000;

test("S119: a cycles past labeled rows, and a manual move stops it", async () => {
  await setupServer();
  try {
    await createClaudePane({ status: "running", prompt: "row-1-S119" });
    await createClaudePane({
      status: "waiting",
      prompt: "row-2-S119",
      userLabel: "parked",
    });
    await createClaudePane({ status: "idle", prompt: "row-3-S119" });
    const agentower = await spawnAgentower();
    await waitFor(agentower, selectedIncludes("row-1-S119"));
    assertEquals(autoPill(await captureOutput(agentower)), false);

    await sendKey(agentower, "a");
    await waitFor(agentower, autoPill);
    await waitFor(agentower, selectedIncludes("row-3-S119"), AUTO_STEP_WAIT_MS);
    await waitFor(agentower, selectedIncludes("row-1-S119"), AUTO_STEP_WAIT_MS);

    await sendKey(agentower, "k");
    await waitFor(
      agentower,
      (o) => selectedIncludes("row-3-S119")(o) && !autoPill(o),
    );
    await new Promise((r) => setTimeout(r, 6000));
    assertEquals(
      selectedIncludes("row-3-S119")(await captureOutput(agentower)),
      true,
    );

    await sendKey(agentower, "a");
    await waitFor(agentower, selectedIncludes("row-1-S119"), AUTO_STEP_WAIT_MS);
    // A click on another card is a manual move too.
    await sendClick(agentower, 0, CARD_1);
    await waitFor(
      agentower,
      (o) => selectedIncludes("row-2-S119")(o) && !autoPill(o),
    );

    // `f` stops it, and `a` does nothing on the free windows screen.
    await sendKey(agentower, "a");
    await waitFor(agentower, autoPill);
    await sendKey(agentower, "f");
    await waitFor(agentower, (o) => o.includes("free windows") && !autoPill(o));
    await sendKey(agentower, "a");
    await new Promise((r) => setTimeout(r, 1500));
    assertEquals(autoPill(await captureOutput(agentower)), false);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S120: Enter right after an auto move jumps to the row it left", async () => {
  await setupServer();
  try {
    const paneX = await createClaudePane({
      status: "running",
      prompt: "row-x-S120",
    });
    const paneY = await createClaudePane({
      status: "running",
      prompt: "row-y-S120",
    });
    const active = async (pane: string) =>
      (await tmux([
        "display-message",
        "-t",
        pane,
        "-p",
        "#{pane_active}#{window_active}",
      ]))
        .trim();

    let agentower = await spawnAgentower();
    await waitFor(agentower, selectedIncludes("row-x-S120"));
    await sendKey(agentower, "a");
    await waitFor(agentower, selectedIncludes("row-y-S120"), AUTO_STEP_WAIT_MS);
    await sendKey(agentower, "Enter");
    await waitForExit();
    assertEquals(await active(paneX), "11");

    agentower = await spawnAgentower();
    await waitFor(agentower, selectedIncludes("row-x-S120"));
    await sendKey(agentower, "a");
    await waitFor(agentower, selectedIncludes("row-y-S120"), AUTO_STEP_WAIT_MS);
    await new Promise((r) => setTimeout(r, 1000));
    await sendKey(agentower, "Enter");
    await waitForExit();
    assertEquals(await active(paneY), "11");
  } finally {
    await teardown();
  }
});

test("S121: sidebar a opens the preview; following the client or p stops it", async () => {
  await setupServer(SIDEBAR);
  try {
    const paneA = await createClaudePane({
      status: "running",
      prompt: "row-a-S121",
    });
    await createClaudePane({ status: "running", prompt: "row-b-S121" });
    await createAwaySession();
    const { clientName } = await attachClient("away");
    const clientTty = (await tmux([
      "display-message",
      "-c",
      clientName,
      "-p",
      "#{client_tty}",
    ])).trim();
    const agentower = await spawnAgentower({
      args: ["--sidebar"],
      env: { AGENTOWER_CLIENT_TTY: clientTty },
    });
    await waitFor(agentower, sidebarSelectedIncludes("row-a-S121"));
    assertEquals(previewOpen(await captureOutput(agentower)), false);

    await sendKey(agentower, "a");
    await waitFor(agentower, (o) => previewOpen(o) && autoPill(o));
    await waitFor(
      agentower,
      sidebarSelectedIncludes("row-b-S121"),
      AUTO_STEP_WAIT_MS,
    );

    await showOnClient(clientName, paneA);
    await waitFor(
      agentower,
      (o) => sidebarSelectedIncludes("row-a-S121")(o) && !autoPill(o),
    );
    // Stopping leaves the preview open.
    assertEquals(previewOpen(await captureOutput(agentower)), true);

    await sendKey(agentower, "a");
    await waitFor(agentower, autoPill);
    await sendKey(agentower, "p");
    await waitFor(agentower, (o) => !previewOpen(o) && !autoPill(o));

    await sendKey(agentower, "q");
    await waitForExit();
  } finally {
    await teardown();
  }
});

// ---- Pull requests ----

const PR_ICON = "\u{F407}";
const PILL_RIGHT = "\u{E0B4}";

async function prCacheDir(): Promise<string> {
  return join(await sandboxHomePath(), ".cache", "agentower");
}

// attemptedAtSec of now keeps every Agentower of the scenario from starting a
// fetch that would replace the fixture for a minute, longer than a scenario
// may run. A time in the future would not: it counts as no fetch at all.
async function writePrCache(
  fetchedAtSec: number,
  sessions: Record<string, number[]>,
  prs: { number: number; ci: string; passed: number; total: number }[],
): Promise<void> {
  const dir = await prCacheDir();
  await mkdir(dir, { recursive: true });
  const cache = {
    version: 1,
    fetchedAtSec,
    attemptedAtSec: Math.floor(Date.now() / 1000),
    branches: {},
    sessions: Object.fromEntries(
      Object.entries(sessions).map(([s, ns]) => [s, ns.map((n) => `o/r#${n}`)]),
    ),
    prs: Object.fromEntries(prs.map((p) => [`o/r#${p.number}`, {
      repo: "o/r",
      number: p.number,
      state: "OPEN",
      draft: false,
      mergedAtSec: null,
      author: "me",
      crossRepo: false,
      ci: p.ci,
      passed: p.passed,
      total: p.total,
      changesRequested: false,
      conflict: false,
    }])),
  };
  await writeFile(join(dir, "pr-status.json"), JSON.stringify(cache));
}

async function clearPrCache(): Promise<void> {
  await rm(await prCacheDir(), { recursive: true, force: true });
}

const PR_PANES = [
  { number: 139, ci: "failure", passed: 3, total: 5 },
  { number: 140, ci: "success", passed: 5, total: 5 },
  { number: 200, ci: "pending", passed: 1, total: 4 },
];

// S122: an idle pane whose PR failed CI waits on it, with the PR at the end of
// row 1 and the PR's CI count on the preview's bottom edge.
test("S122: popup rows show the PR on row 1, an idle pane with failed CI waits", async () => {
  await setupServer({ cols: 200, rows: 40 });
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    await writePrCache(nowSec, {
      "claude/s122-a": [139, 140],
      "claude/s122-b": [200],
    }, PR_PANES);
    const home = await sandboxHomePath();
    const idle = await createClaudePane({
      cwd: home,
      status: "idle",
      prompt: "row-S122a",
      sessionId: "s122-a",
      lastTool: "Bash",
      lastActivityAtSec: nowSec - 12 * 60,
    });
    await setContextPct(idle, 41);
    await createClaudePane({
      cwd: home,
      status: "running",
      prompt: "row-S122b",
      sessionId: "s122-b",
      currentTool: "Bash",
    });
    const agentower = await spawnAgentower({ selfPane: idle });
    const out = await waitFor(
      agentower,
      (o) => o.includes("row-S122b") && o.includes("ci failed · " + PR_ICON),
    );
    const lines = out.split("\n");
    const taskOf = (task: string) => lines.find((l) => l.includes(task)) ?? "";
    const rowOf = (task: string) =>
      lines[lines.findIndex((l) => l.includes(task)) + 1] ?? "";
    assertStringIncludes(taskOf("row-S122a"), "◐ wait");
    assertStringIncludes(
      taskOf("row-S122a"),
      `${PR_ICON} #139 +1 ${PILL_RIGHT}`,
    );
    assertStringIncludes(rowOf("row-S122a"), "! ci failed");
    assertFalse(rowOf("row-S122a").includes(PR_ICON), rowOf("row-S122a"));
    assertFalse(/ 12m /.test(rowOf("row-S122a")), rowOf("row-S122a"));
    assertStringIncludes(taskOf("row-S122b"), `${PR_ICON} #200 ${PILL_RIGHT}`);
    assertFalse(rowOf("row-S122b").includes("!"), rowOf("row-S122b"));
    assertStringIncludes(
      out,
      `claude · ci failed · ${PR_ICON} #139 3/5 +1 · 41% · 12m ─╯`,
    );
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await clearPrCache();
    await teardown();
  }
});

// S123: the sidebar puts the PR on the right of the location row and keeps the
// task row to itself; the wait reason and an old fetch's `stale` go to the
// preview's bottom edge.
test("S123: sidebar rows show the PR, the footer names the reason and stale", async () => {
  await setupServer(SIDEBAR);
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    await writePrCache(nowSec - 600, { "claude/s123": [139] }, PR_PANES);
    const pane = await createClaudePane({
      cwd: await sandboxHomePath(),
      status: "waiting",
      waitReason: "idle prompt",
      prompt: "row-S123",
      sessionId: "s123",
    });
    await setContextPct(pane, 34);
    const agentower = await spawnAgentower({ args: ["--sidebar"] });
    const listed = await waitFor(
      agentower,
      (o) => o.includes("row-S123") && o.includes(`${PR_ICON} #139`),
    );
    const rows = listed.split("\n");
    const at = rows.findIndex((l) => l.includes("row-S123"));
    const location = rows[at - 1] ?? "";
    assertEquals(
      location.trimEnd().endsWith(`${PR_ICON} #139 ${PILL_RIGHT}`),
      true,
      location,
    );
    assertEquals(
      stringCells(location.trimEnd()) <= SIDEBAR.cols - 1,
      true,
      location,
    );
    assertFalse(rows[at].includes(PR_ICON), rows[at]);

    await sendKey(agentower, "p");
    const opened = await waitFor(
      agentower,
      (o) => previewOpen(o) && o.includes("stale"),
    );
    const footer = opened.split("\n").find((l) => l.includes("stale"))!;
    assertStringIncludes(
      footer,
      `claude · ci failed · ${PR_ICON} #139 3/5 stale`,
    );
    assertEquals(stringCells(footer.trimEnd()), SIDEBAR.cols);
    await sendKey(agentower, "q");
    await waitForExit();
  } finally {
    await clearPrCache();
    await teardown();
  }
});

// S124: with no cache, opening Agentower starts the fetch in a process of its
// own, which leaves a cache behind; with nothing to ask GitHub (no repository,
// no transcript) it records an empty, successful fetch.
test("S124: opening Agentower without a PR cache starts a background fetch", async () => {
  await setupServer({ cols: 120, rows: 30 });
  try {
    await clearPrCache();
    await createClaudePane({
      cwd: await sandboxHomePath(),
      status: "idle",
      prompt: "row-S124",
      sessionId: "s124",
    });
    const agentower = await spawnAgentower();
    await waitFor(agentower, (o) => o.includes("row-S124"));
    const path = join(await prCacheDir(), "pr-status.json");
    const deadline = Date.now() + 10_000;
    let text = "";
    while (Date.now() < deadline) {
      text = await readFile(path, "utf8").catch(() => "");
      if (text) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const cache = JSON.parse(text || "null");
    assertEquals(typeof cache?.fetchedAtSec, "number", text);
    assertEquals(cache.prs, {});
    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await clearPrCache();
    await teardown();
  }
});

// The user keys tmux.conf binds for WezTerm's Cmd+] / Cmd+[, taken from the
// real file so the scenario runs the shipped lines; only the binary and the
// log are pointed at the sandbox.
async function loadStepBindings(): Promise<string> {
  const conf = await readFile(
    join(import.meta.dirname, "../config/tmux.conf"),
    "utf8",
  );
  const lines = conf.split("\n").filter((line) =>
    /^set -s user-keys\[[01]\] /.test(line) ||
    /^bind-key -n User[01] /.test(line)
  );
  assertEquals(lines.length, 4, lines.join("\n"));
  const bin = process.env.AGENTOWER_E2E_BIN ??
    join(import.meta.dirname, "agentower-main.ts");
  const home = await sandboxHomePath();
  const log = join(home, "agentower-step.log");
  const dir = await mkdtemp("/tmp/agentower-e2e-step-");
  const path = join(dir, "step.conf");
  // The server runs with the developer's HOME and the sidebar with the
  // sandbox's; the step has to find the sidebars under the sandbox HOME
  // (followers.ts), as the real ones share one HOME.
  await writeFile(
    path,
    lines.map((line) =>
      line
        .replaceAll(
          "~/.local/share/agentower/agentower",
          `env HOME=${home} ${bin}`,
        )
        .replaceAll("~/Library/Logs/agentower-step.log", log)
    ).join("\n") + "\n",
  );
  await tmux(["source-file", path]);
  return log;
}

const STEP_NEXT = "\x1b[5;30012~";
const STEP_PREV = "\x1b[5;30013~";

// S125: Cmd+] / Cmd+[ arrive as user keys on the client that pressed them and
// move it along the agent panes in list order: from a shell session to the
// first agent after it, through a labeled one, across sessions, wrapping at
// both ends; a burst of two presses moves two steps; with a popup open the key
// does nothing.
test("S125: user keys step the pressing client through agent panes", async () => {
  await setupServer();
  try {
    const paneA = await createClaudePane({ status: "running", prompt: "a" });
    const paneB = await createClaudePane({
      status: "idle",
      prompt: "b",
      sessionId: "s125b",
      userLabel: "review",
      userLabelSession: "s125b",
    });
    const paneC = await createClaudePane({ status: "waiting", prompt: "c" });
    await tmux(["new-session", "-d", "-s", "zz", "-x", "200", "-y", "50"]);
    await tmux(["move-window", "-s", paneC, "-t", "zz:"]);
    await createAwaySession();
    const log = await loadStepBindings();
    const { clientName, hostPane } = await attachClient("away");
    const press = async (seq: string, want: string) => {
      await sendBurst(hostPane, seq);
      const view = await waitForClientPane(clientName, want);
      const err = await readFile(log, "utf8").catch(() => "");
      assertEquals(view.pane, want, err);
    };

    await press(STEP_NEXT, paneA);
    await press(STEP_NEXT, paneB);
    await press(STEP_NEXT, paneC);
    assertEquals((await clientView(clientName)).session, "zz");
    await press(STEP_NEXT, paneA);
    await press(STEP_PREV, paneC);

    await press(STEP_NEXT + STEP_NEXT, paneB);
    await new Promise((r) => setTimeout(r, 500));
    assertEquals((await clientView(clientName)).pane, paneB);

    tmux(["display-popup", "-c", clientName, "-E", "cat"]).catch(() => {});
    await new Promise((r) => setTimeout(r, 500));
    await sendBurst(hostPane, STEP_NEXT);
    await new Promise((r) => setTimeout(r, 1000));
    assertEquals((await clientView(clientName)).pane, paneB);
    await tmux(["display-popup", "-C", "-c", clientName]);

    await press(STEP_NEXT, paneC);
  } finally {
    await teardown();
  }
});

// S126: a sidebar moves its selection as soon as Cmd+] has moved its client,
// rather than at its next one-second tick: `--next` signals it once the
// switch is done. Each of three presses has to land well inside a tick, which
// polling alone meets only by chance.
test("S126: sidebar follows a user-key step without waiting for its tick", async () => {
  await setupServer(SIDEBAR);
  try {
    const paneA = await createClaudePane({
      status: "running",
      prompt: "row-a-S126",
    });
    await createClaudePane({ status: "running", prompt: "row-b-S126" });
    await createClaudePane({ status: "running", prompt: "row-c-S126" });
    await createAwaySession();
    await loadStepBindings();
    const { clientName, hostPane } = await attachClient("away");
    const clientTty = (await tmux([
      "display-message",
      "-c",
      clientName,
      "-p",
      "#{client_tty}",
    ])).trim();
    await showOnClient(clientName, paneA);
    const agentower = await spawnAgentower({
      args: ["--sidebar"],
      env: { AGENTOWER_CLIENT_TTY: clientTty },
    });
    await waitFor(agentower, sidebarSelectedIncludes("row-a-S126"));
    await new Promise((r) => setTimeout(r, 1500));

    const took: number[] = [];
    for (const row of ["row-b-S126", "row-c-S126", "row-a-S126"]) {
      const started = Date.now();
      await sendBurst(hostPane, STEP_NEXT);
      await waitFor(agentower, sidebarSelectedIncludes(row), 3000);
      took.push(Date.now() - started);
      await new Promise((r) => setTimeout(r, 300));
    }
    console.error(`S126 follow ms: ${took.join(", ")}`);
    assertEquals(took.every((ms) => ms < 450), true, `follow ms: ${took}`);

    await sendKey(agentower, "q");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S127: a line break or US inside a value keeps the pane and the window listed", async () => {
  await setupServer();
  const root = await mkdtemp("/tmp/agentower-sep-");
  try {
    await createClaudePane({ status: "running", prompt: "us\x1fin-S127" });
    await createClaudePane({
      status: "waiting",
      waitReason: "perm\nsecond",
      prompt: "reason-S127",
    });
    await mkdir(`${root}/nl\ndir`);
    await createClaudePane({
      status: "running",
      prompt: "dir-S127",
      startDir: `${root}/nl\ndir`,
    });
    await createFreeSession("free-S127", `${root}/free\nline`);
    const agentower = await spawnAgentower();
    const out = await waitFor(agentower, (o) => o.includes("dir-S127"));
    assertStringIncludes(out, "us in-S127");
    assertStringIncludes(out, "perm second");

    await sendKey(agentower, "f");
    await waitFor(agentower, (o) => o.includes("free line"));

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
    await rm(root, { recursive: true }).catch(() => {});
  }
});

// ---- x / X (end_session.ts) ----

async function commandOf(pane: string): Promise<string> {
  return (await tmux([
    "list-panes",
    "-a",
    "-F",
    "#{pane_id} #{pane_current_command}",
  ])).split("\n").find((l) => l.startsWith(`${pane} `))?.split(" ")[1] ?? "";
}

async function awaitCommand(
  pane: string,
  want: string,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let got = await commandOf(pane);
  while (got !== want && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    got = await commandOf(pane);
  }
  assertEquals(got, want, `pane ${pane}`);
}

const MAIN = process.env.AGENTOWER_E2E_BIN ??
  join(import.meta.dirname, "agentower-main.ts");
const AGENT_COMMAND = ".claude-wrapped";
// macOS runs `sh` as bash.
const SHELL = "bash";
const GONE = "";
const lastLine = (o: string) => o.trimEnd().split("\n").at(-1) ?? "";
const asks = (question: string) => (o: string) =>
  lastLine(o).includes(question) && /  y\b/.test(lastLine(o));

test("S130: x stops an idle agent at once, asks for a running one, and leaves the shell", async () => {
  await setupServer();
  try {
    const idle = await createClaudePane({
      status: "idle",
      prompt: "idle-S130",
      shell: true,
    });
    const busy = await createClaudePane({
      status: "running",
      prompt: "busy-S130",
      shell: true,
    });
    const asked = await createClaudePane({
      status: "waiting",
      waitReason: "permission",
      prompt: "asked-S130",
      shell: true,
    });
    const agentower = await spawnAgentower();
    await waitFor(agentower, selectedIncludes("idle-S130"));

    // Ctrl+X reaches Ink as `x`.
    await sendKey(agentower, "C-x");
    await new Promise((r) => setTimeout(r, 500));
    assertEquals(await commandOf(idle), AGENT_COMMAND);

    await sendKey(agentower, "x");
    await awaitCommand(idle, SHELL);
    const next = await waitFor(agentower, (o) => !o.includes("idle-S130"));
    assertStringIncludes(selectedLine(next), "busy-S130");

    await sendKey(agentower, "x");
    await waitFor(agentower, asks("? running"));
    // Any other key drops the question and does nothing else.
    await sendKey(agentower, "j");
    const kept = await waitFor(agentower, (o) => o.includes("next wait"));
    assertStringIncludes(selectedLine(kept), "busy-S130");
    await sendKey(agentower, "y");
    await new Promise((r) => setTimeout(r, 500));
    assertEquals(await commandOf(busy), AGENT_COMMAND);

    await sendKey(agentower, "x");
    await waitFor(agentower, asks("Stop "));
    await sendKey(agentower, "y");
    await awaitCommand(busy, SHELL);
    await waitFor(agentower, selectedIncludes("asked-S130"));

    // The agent goes on its own while the question stands.
    await sendKey(agentower, "x");
    await waitFor(agentower, asks("? waiting for permission"));
    await sendKey(asked, "C-c");
    await waitFor(agentower, (o) => o.includes("No agents"));
    await sendKey(agentower, "y");
    await new Promise((r) => setTimeout(r, 300));
    assertEquals(await commandOf(asked), SHELL);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S131: X closes the agent's window, asks over another pane, and keeps a session's last", async () => {
  await setupServer();
  try {
    const first = await createClaudePane({
      status: "idle",
      prompt: "first-S131",
      shell: true,
    });
    const split = await createClaudePane({
      status: "waiting",
      waitReason: "idle prompt",
      prompt: "split-S131",
      shell: true,
    });
    const beside = (await tmux([
      "split-window",
      "-d",
      "-P",
      "-F",
      "#{pane_id}",
      "-t",
      split,
      "exec cat",
    ])).trim();
    const alone = await createClaudePane({
      status: "idle",
      prompt: "alone-S131",
      shell: true,
    });
    await tmux(["new-session", "-d", "-s", "zz", "-x", "200", "-y", "50"]);
    await tmux(["move-window", "-k", "-s", alone, "-t", "zz:0"]);
    const agentower = await spawnAgentower();
    await waitFor(agentower, selectedIncludes("first-S131"));

    await sendKey(agentower, "X");
    await awaitCommand(first, GONE);
    await waitFor(agentower, selectedIncludes("split-S131"));

    await sendKey(agentower, "X");
    await waitFor(agentower, asks("? also open: cat"));
    await sendKey(agentower, "Escape");
    await waitFor(agentower, (o) => o.includes("next wait"));
    assertEquals(await commandOf(split), AGENT_COMMAND);
    await sendKey(agentower, "X");
    await waitFor(agentower, asks("Close "));
    await sendKey(agentower, "y");
    await awaitCommand(split, GONE);
    assertEquals(await commandOf(beside), GONE);
    await waitFor(agentower, selectedIncludes("alone-S131"));

    await sendKey(agentower, "X");
    await waitFor(agentower, (o) => o.includes(": last window kept"));
    assertEquals(await commandOf(alone), SHELL);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S132: X on the free screen closes an idle shell and asks while something runs", async () => {
  await setupServer();
  try {
    await createFreeSession("kept-S132");
    const root = await sandboxHomePath();
    const freeWindow = async (name: string, job?: string) => {
      await mkdir(`${root}/${name}`, { recursive: true });
      const pane = (await tmux([
        "new-window",
        "-d",
        "-P",
        "-F",
        "#{pane_id}",
        "-t",
        "kept-S132",
        "-c",
        `${root}/${name}`,
        "exec sh",
      ])).trim();
      if (job) await tmux(["send-keys", "-t", pane, job, "Enter"]);
      return pane;
    };
    const idle = await freeWindow("idle-S132");
    const job = await freeWindow("job-S132", "tail -f /dev/null &");
    await new Promise((r) => setTimeout(r, 500));
    const agentower = await spawnAgentower();
    await sendKey(agentower, "f");
    await waitFor(agentower, onFreeScreen);

    await selectFreeRow(agentower, "idle-S132");
    await sendKey(agentower, "x");
    await new Promise((r) => setTimeout(r, 400));
    assertEquals(await commandOf(idle), SHELL);
    await sendKey(agentower, "X");
    await awaitCommand(idle, GONE);
    await waitFor(agentower, (o) => !o.includes("idle-S132"));

    await selectFreeRow(agentower, "job-S132");
    await sendKey(agentower, "X");
    await waitFor(agentower, asks("Close job-S132? tail is running"));
    await sendKey(agentower, "Escape");
    await waitFor(agentower, onFreeScreen);
    assertEquals(await commandOf(job), SHELL);
    await sendKey(agentower, "X");
    await waitFor(agentower, asks("tail is running"));
    await sendKey(agentower, "y");
    await awaitCommand(job, GONE);
    await waitFor(agentower, (o) => !freeRow(o, "job-S132"));

    await selectFreeRow(agentower, "kept-S132");
    await sendKey(agentower, "X");
    await waitFor(agentower, (o) => o.includes("kept-S132: last window kept"));
    await tmux(["has-session", "-t", "kept-S132"]);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S133: Codex is quit with Ctrl+C, out of copy mode, and never signalled or cut short", async () => {
  await setupServer();
  try {
    const log = `${await sandboxHomePath()}/codex-keys`;
    const codex = await createClaudePane({
      agent: "codex",
      status: "idle",
      prompt: "codex-S133",
      shell: true,
      ends: `ctrl-c ${log}`,
    });
    // Copy mode before the stub is up would leave it no screen to enter.
    for (let i = 0; i < 40; i++) {
      if ((await readFile(log, "utf8").catch(() => "")) !== "") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    await tmux(["copy-mode", "-t", codex]);
    const agentower = await spawnAgentower();
    await waitFor(agentower, selectedIncludes("codex-S133"));
    await sendKey(agentower, "x");
    await awaitCommand(codex, SHELL);
    assertEquals(await readFile(log, "utf8"), "READY\nCTRL-C\nCTRL-C\nQUIT\n");

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S134: an agent that does not stop keeps its window, and the list says so", async () => {
  await setupServer();
  try {
    const home = await sandboxHomePath();
    await mkdir(`${home}/Library/Logs`, { recursive: true });
    const pane = await createClaudePane({
      status: "idle",
      prompt: "stubborn-S134",
      shell: true,
      ends: "stubborn",
    });
    const agentower = await spawnAgentower();
    await waitFor(agentower, selectedIncludes("stubborn-S134"));
    await sendKey(agentower, "X");
    await waitFor(agentower, (o) => selectedLine(o).includes("stopping"));
    await waitFor(agentower, (o) => o.includes(": did not stop"), 8000);
    await waitFor(agentower, (o) => selectedLine(o).includes("idle"));
    assertEquals(await commandOf(pane), AGENT_COMMAND);
    assertStringIncludes(
      await readFile(`${home}/Library/Logs/agentower-end.log`, "utf8"),
      `close ${pane} claude: did not stop`,
    );

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S135: closing Agentower right after X lets the stop and the close finish", async () => {
  await setupServer();
  try {
    const slow = await createClaudePane({
      status: "idle",
      prompt: "slow-S135",
      shell: true,
      ends: "slow",
    });
    const agentower = await spawnAgentower();
    await waitFor(agentower, selectedIncludes("slow-S135"));
    await sendKey(agentower, "X");
    await sendKey(agentower, "Escape");
    await waitForExit();
    assertEquals(await commandOf(slow), AGENT_COMMAND);
    await awaitCommand(slow, GONE);
  } finally {
    await teardown();
  }
});

test("S136: the sidebar asks within its width and shows stopping on the task line", async () => {
  await setupServer(SIDEBAR);
  try {
    const pane = await createClaudePane({
      status: "running",
      prompt: "side-S136",
      shell: true,
      ends: "slow",
    });
    const agentower = await spawnAgentower({ args: ["--sidebar"] });
    await waitFor(agentower, sidebarSelectedIncludes("side-S136"));
    assertStringIncludes(lastLine(await captureOutput(agentower)), "a auto");
    await sendKey(agentower, "X");
    const asked = await waitFor(agentower, asks("? running"));
    assertEquals(stringCells(lastLine(asked)) <= SIDEBAR.cols, true, asked);
    await sendKey(agentower, "y");
    await waitFor(agentower, sidebarSelectedIncludes("stopping"));
    await awaitCommand(pane, GONE);
    await waitFor(agentower, (o) => o.includes("No agents"));

    await sendKey(agentower, "q");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S137: x right after an auto move stops the row it left", async () => {
  await setupServer();
  try {
    const left = await createClaudePane({
      status: "idle",
      prompt: "left-S137",
      shell: true,
    });
    const moved = await createClaudePane({
      status: "idle",
      prompt: "moved-S137",
      shell: true,
    });
    const agentower = await spawnAgentower();
    await waitFor(agentower, selectedIncludes("left-S137"));
    await sendKey(agentower, "a");
    await waitFor(agentower, selectedIncludes("moved-S137"), AUTO_STEP_WAIT_MS);
    await sendKey(agentower, "x");
    await awaitCommand(left, SHELL);
    assertEquals(await commandOf(moved), AGENT_COMMAND);
    assertFalse(/ auto \ds /.test(await captureOutput(agentower)));

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S138: an agent that is its pane's own process leaves a shell and its session", async () => {
  await setupServer();
  try {
    const stopped = await createClaudePane({
      status: "idle",
      prompt: "stopped-S138",
    });
    await tmux(["new-session", "-d", "-s", "solo", "-x", "200", "-y", "50"]);
    await tmux(["move-window", "-k", "-s", stopped, "-t", "solo:0"]);
    const { clientName } = await attachClient("solo");
    const agentower = await spawnAgentower();
    await waitFor(agentower, selectedIncludes("stopped-S138"));
    const shell = (await tmux(["show-options", "-gv", "default-shell"])).trim()
      .split("/").at(-1)!;

    await sendKey(agentower, "x");
    await awaitCommand(stopped, shell);
    await waitFor(agentower, (o) => o.includes("No agents"));

    const closed = await createClaudePane({
      status: "idle",
      prompt: "closed-S138",
    });
    await tmux(["move-window", "-k", "-s", closed, "-t", "solo:0"]);
    await waitFor(agentower, selectedIncludes("closed-S138"));
    await sendKey(agentower, "X");
    await waitFor(agentower, (o) => o.includes(": last window kept"));
    await awaitCommand(closed, shell);
    assertEquals(
      (await tmux(["show-options", "-p", "-t", closed])).includes(
        "remain-on-exit",
      ),
      false,
    );
    assertStringIncludes(
      await tmux(["list-clients", "-F", "#{client_name}"]),
      clientName,
    );

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S139: what appears after the key or the question is not closed", async () => {
  await setupServer();
  try {
    const split = async (pane: string) =>
      (await tmux([
        "split-window",
        "-d",
        "-P",
        "-F",
        "#{pane_id}",
        "-t",
        pane,
        "exec cat",
      ])).trim();
    const slow = await createClaudePane({
      status: "idle",
      prompt: "slow-S139",
      shell: true,
      ends: "slow",
    });
    const busy = await createClaudePane({
      status: "running",
      prompt: "busy-S139",
      shell: true,
    });
    const agentower = await spawnAgentower();
    await waitFor(agentower, selectedIncludes("slow-S139"));
    await sendKey(agentower, "X");
    await waitFor(agentower, (o) => selectedLine(o).includes("stopping"));
    const during = await split(slow);
    await waitFor(agentower, (o) => o.includes(": stopped, window in use"));
    assertEquals(await commandOf(slow), SHELL);
    assertEquals(await commandOf(during), "cat");

    await waitFor(agentower, selectedIncludes("busy-S139"));
    await sendKey(agentower, "X");
    await waitFor(agentower, asks("? running"));
    const after = await split(busy);
    await sendKey(agentower, "y");
    await waitFor(agentower, (o) => o.includes(": changed, nothing done"));
    assertEquals(await commandOf(busy), AGENT_COMMAND);
    assertEquals(await commandOf(after), "cat");

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S140: two closes at once leave a session its last window", async () => {
  await setupServer();
  try {
    const socket = (await tmux(["display-message", "-p", "#{socket_path}"]))
      .trim();
    const home = await sandboxHomePath();
    // From a shell, and as the pane's own process, whose end closes the pane.
    for (const shell of [true, false]) {
      const session = `duo-${shell}`;
      await tmux(["new-session", "-d", "-s", session, "-x", "200"]);
      const panes: string[] = [];
      for (const index of [0, 1]) {
        const pane = await createClaudePane({
          status: "idle",
          prompt: `duo-S140-${index}`,
          shell,
        });
        await tmux([
          "move-window",
          "-k",
          "-s",
          pane,
          "-t",
          `${session}:${index}`,
        ]);
        await awaitCommand(pane, AGENT_COMMAND);
        panes.push(pane);
      }
      const codes = await Promise.all(
        panes.map(async (paneId) =>
          (await run(MAIN, [
            "--end",
            JSON.stringify({
              op: "close",
              paneId,
              agent: "claude",
              sessionId: "",
              accepted: [],
              closes: true,
            }),
          ], { env: { TMUX: `${socket},1,0`, HOME: home } })).code
        ),
      );
      assertEquals(codes.toSorted(), [0, 3], session);
      const left = await tmux([
        "list-panes",
        "-s",
        "-t",
        session,
        "-F",
        "#{pane_dead}",
      ]);
      assertEquals(left.trim(), "0", session);
    }
  } finally {
    await teardown();
  }
});

test("S141: Codex in a synchronized window is not sent a Ctrl+C its neighbour would get", async () => {
  await setupServer();
  try {
    const log = `${await sandboxHomePath()}/codex-keys`;
    const codex = await createClaudePane({
      agent: "codex",
      status: "idle",
      prompt: "sync-S141",
      shell: true,
      ends: `ctrl-c ${log}`,
    });
    const beside = (await tmux([
      "split-window",
      "-d",
      "-P",
      "-F",
      "#{pane_id}",
      "-t",
      codex,
      "exec cat",
    ])).trim();
    await tmux(["set-option", "-w", "-t", codex, "synchronize-panes", "on"]);
    const agentower = await spawnAgentower();
    await waitFor(agentower, selectedIncludes("sync-S141"));
    await sendKey(agentower, "x");
    await waitFor(agentower, (o) => o.includes(": did not stop"), 8000);
    assertEquals(await commandOf(beside), "cat");
    assertEquals(await readFile(log, "utf8"), "READY\n");

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S142: closing the client's own window from the sidebar selects the next row", async () => {
  await setupServer(SIDEBAR);
  try {
    // tmux moves the client to the window it was on before, `back`.
    const pane = async (name: string) =>
      await createClaudePane({ status: "idle", prompt: name, shell: true });
    const back = await pane("back-S142");
    const shut = await pane("shut-S142");
    await pane("next-S142");
    const { clientName } = await attachClient("test");
    await tmux(["switch-client", "-c", clientName, "-t", back]);
    await tmux(["switch-client", "-c", clientName, "-t", shut]);
    const clientTty = (await tmux([
      "display-message",
      "-c",
      clientName,
      "-p",
      "#{client_tty}",
    ])).trim();
    const gone = `${await sandboxHomePath()}/gone-S142`;
    await mkdir(gone);
    const agentower = await spawnAgentower({
      args: ["--sidebar"],
      env: { AGENTOWER_CLIENT_TTY: clientTty },
      cwd: gone,
    });
    await waitFor(agentower, sidebarSelectedIncludes("shut-S142"));
    // A sidebar outlives the worktree it was opened in.
    await rm(gone, { recursive: true });
    await sendKey(agentower, "X");
    await awaitCommand(shut, GONE);
    await waitFor(agentower, (o) => !o.includes("shut-S142"));
    await new Promise((r) => setTimeout(r, 2500));
    assertEquals(
      sidebarSelectedIncludes("next-S142")(await captureOutput(agentower)),
      true,
    );

    await sendKey(agentower, "q");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S143: a busy opencode is interrupted before it is ended", async () => {
  await setupServer();
  try {
    const log = `${await sandboxHomePath()}/opencode-keys`;
    const opencode = await createClaudePane({
      agent: "opencode",
      status: "running",
      prompt: "opencode-S143",
      shell: true,
      ends: `ctrl-c ${log}`,
    });
    const agentower = await spawnAgentower();
    await waitFor(agentower, selectedIncludes("opencode-S143"));
    await sendKey(agentower, "x");
    await waitFor(agentower, asks("? running"));
    await sendKey(agentower, "y");
    await awaitCommand(opencode, SHELL);
    assertEquals(
      await readFile(log, "utf8"),
      "READY\nKEY\nKEY\nKEY\nSIGNAL\n",
    );

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});

test("S144: an agent that ends after the time limit does not take its session along", async () => {
  await setupServer();
  try {
    const late = await createClaudePane({
      status: "idle",
      prompt: "late-S144",
      ends: "late",
    });
    await tmux(["new-session", "-d", "-s", "solo", "-x", "200", "-y", "50"]);
    await tmux(["move-window", "-k", "-s", late, "-t", "solo:0"]);
    const agentower = await spawnAgentower();
    await waitFor(agentower, selectedIncludes("late-S144"));
    await sendKey(agentower, "x");
    await waitFor(agentower, (o) => o.includes(": did not stop"), 8000);
    await waitFor(agentower, (o) => o.includes("No agents"), 8000);
    await tmux(["has-session", "-t", "solo"]);

    await sendKey(agentower, "Escape");
    await waitForExit();
  } finally {
    await teardown();
  }
});
