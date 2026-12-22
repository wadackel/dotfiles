import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { Box, renderToString } from "ink";
import { previewFooterTokens } from "./components.tsx";
import type { PaneRow } from "./pane_row.ts";
import type { RowPr } from "./pr_status.ts";
import {
  type FieldPlacement,
  type Place,
  type RowInputs,
  type Surface,
  SURFACES,
} from "./surface.ts";

const NOW = 1_000_000;

// A row that draws every segment a value can turn on, so switching one value
// shows whether it reaches the screen.
const BASE: RowInputs = {
  startup: false,
  paneId: "%1",
  target: "s:1.0",
  currentCommand: "claude",
  currentPath: "/w/base",
  agent: "claude",
  status: "idle",
  startedAtSec: null,
  cwd: "",
  worktreeBranch: "",
  subagents: "",
  prompt: "base prompt",
  sessionSummary: undefined,
  waitReason: "",
  currentTool: "",
  sessionId: "sess",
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
  repoName: undefined,
  worktreeName: undefined,
  repoSlug: undefined,
  defaultBranch: undefined,
  issueSlug: undefined,
  pr: null,
  stopping: false,
  taskProgress: null,
};

const PR: RowPr = {
  primary: {
    repo: "o/r",
    number: 77,
    state: "OPEN",
    draft: false,
    mergedAtSec: null,
    author: "me",
    crossRepo: false,
    ci: "success",
    passed: 2,
    total: 2,
    changesRequested: false,
    conflict: false,
  },
  others: 0,
};

// How each value is switched on, with what else it needs to show at all (a
// wait reason only on a waiting pane). Keyed by RowInputs, so a new value
// needs a sample before this test builds.
const SAMPLES: {
  [K in keyof RowInputs]-?: {
    on: RowInputs[K];
    with?: Partial<RowInputs>;
  };
} = {
  startup: { on: true },
  paneId: { on: "%9" },
  target: { on: "zz:9.9" },
  currentCommand: { on: "zqcmd" },
  currentPath: { on: "/w/zqpath" },
  agent: { on: "codex" },
  status: { on: "running" },
  startedAtSec: { on: NOW - 600, with: { status: "running" } },
  cwd: { on: "/w/zqcwd", with: { currentPath: "" } },
  worktreeBranch: { on: "zqbr" },
  subagents: { on: "Explore:a1" },
  prompt: { on: "zq prompt" },
  sessionSummary: { on: "zq summary" },
  waitReason: { on: "zq reason", with: { status: "waiting" } },
  currentTool: { on: "Bash" },
  sessionId: { on: "other" },
  lastTool: { on: "Read" },
  lastEditFile: { on: "/w/zqfile.ts" },
  lastActivityAtSec: { on: NOW - 600 },
  currentToolSubject: { on: "zqsubj", with: { currentTool: "Bash" } },
  lastToolSubject: { on: "zqlast", with: { lastTool: "Read" } },
  lastToolError: { on: "boom", with: { lastTool: "Read" } },
  contextUsedPct: { on: 42 },
  userLabel: { on: "review" },
  background: { on: "agent 1", with: { status: "running" } },
  backgroundUntilSec: { on: NOW + 600, with: { background: "agent 1" } },
  repoName: { on: "zqrepo" },
  worktreeName: { on: "zqwt", with: { repoName: "zqrepo" } },
  repoSlug: { on: "zq/slug" },
  defaultBranch: { on: "zqmain", with: { worktreeBranch: "zqmain" } },
  issueSlug: { on: "zq/issues", with: { prompt: "fix #12" } },
  pr: { on: PR },
  stopping: { on: true },
  taskProgress: { on: { done: 3, total: 7 } },
};

// The widths each surface draws its cards at: a 152-column popup's list, and
// the 48-column sidebar.
const LIST_WIDTH: Record<Surface["mode"], number> = { popup: 91, sidebar: 48 };

function drawCard(surface: Surface, inputs: RowInputs): string {
  const { taskProgress, ...row } = inputs;
  const width = LIST_WIDTH[surface.mode];
  return renderToString(
    <Box width={width}>
      <surface.RowLine
        row={row as PaneRow}
        selected={false}
        taskProgress={taskProgress}
        listWidth={width}
      />
    </Box>,
    { columns: width },
  );
}

function drawFooter(inputs: RowInputs): string {
  const { taskProgress: _, ...row } = inputs;
  return previewFooterTokens(row as PaneRow, { now: NOW, stale: false })
    .map((t) => `${t.text}${t.href ?? ""}`).join("");
}

function measured(surface: Surface): Record<string, readonly Place[]> {
  const out: Record<string, readonly Place[]> = {};
  for (const key of Object.keys(SAMPLES) as (keyof RowInputs)[]) {
    const sample = SAMPLES[key];
    const off = { ...BASE, ...sample.with };
    const on = { ...off, [key]: sample.on };
    const places: Place[] = [];
    if (drawCard(surface, off) !== drawCard(surface, on)) places.push("card");
    if (drawFooter(off) !== drawFooter(on)) places.push("footer");
    out[key] = places;
  }
  return out;
}

for (const surface of Object.values(SURFACES) as Surface[]) {
  test(`${surface.mode} fields: each value shows where surface.ts says it does`, () => {
    const declared: Record<string, readonly Place[]> = {
      ...(surface.fields as FieldPlacement),
    };
    assertEquals(
      measured(surface),
      declared,
      `SURFACES.${surface.mode}.fields in surface.ts disagrees with what ` +
        `${surface.RowLine.name} and previewFooterTokens draw. Decide where ` +
        `the value belongs on this surface and on the other one, then make ` +
        `the table and the drawing agree.`,
    );
  });
}

// A difference written as a branch on the mode in place, rather than as a
// field of Surface, is one the other surface never had to decide.
const MODE_BRANCH_RE =
  /\bmode\s*[!=]==|["'](?:sidebar|popup)["']|\bsidebar\s*\?|\bisSidebar\b/;

test("surface branches: no source tests the mode outside surface.ts", () => {
  const dir = import.meta.dirname;
  const offenders: string[] = [];
  for (const name of readdirSync(dir)) {
    if (!/\.tsx?$/.test(name) || name === "surface.ts") continue;
    if (/_test\.tsx?$|_harness\.ts$|-bench\.ts$/.test(name)) continue;
    const lines = readFileSync(join(dir, name), "utf8").split("\n");
    lines.forEach((line, i) => {
      const code = line.replace(/\/\/.*$/, "");
      if (MODE_BRANCH_RE.test(code)) {
        offenders.push(`${name}:${i + 1}: ${line.trim()}`);
      }
    });
  }
  assertEquals(
    offenders,
    [],
    "Add the difference as a field of Surface in surface.ts and set it for " +
      "both entries of SURFACES, then read that field here.",
  );
});
