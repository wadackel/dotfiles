// The popup (prefix+e) and the WezTerm sidebar (--sidebar) run the same App.
// Every way they differ is a field of `Surface`, set once for each of them in
// SURFACES, so a new difference has to be decided for both: the type will not
// take one without the other. App and main read these fields and never test
// the mode itself; surface_test.tsx fails on a `mode ===` or a "sidebar" /
// "popup" literal outside this file.

import type React from "react";
import type { PaneRow } from "./pane_row.ts";
import {
  PaneRowLine,
  type RowLineProps,
  SidebarRowLine,
  type TaskProgress,
} from "./components.tsx";

export type AgentowerMode = "popup" | "sidebar";

export function agentowerMode(args: string[]): AgentowerMode {
  return args.includes("--sidebar") ? "sidebar" : "popup";
}

// Everything a list card and the preview's bottom edge are drawn from.
export type RowInputs = PaneRow & { taskProgress: TaskProgress | null };

// Where a value reaches the screen: the list card, the preview's bottom edge
// (previewFooterTokens, shared by both surfaces), both, or neither ([]).
export type Place = "card" | "footer";

// One entry per key of RowInputs, so a value added to PaneRow does not build
// until each surface says where it shows. surface_test.tsx renders every
// value on and off and fails when a surface draws it somewhere else.
export type FieldPlacement = {
  readonly [K in keyof RowInputs]-?: readonly Place[];
};

export interface SurfaceLayout {
  // "split" puts the preview beside the list once the terminal is wide enough
  // and under it otherwise; "single" keeps one column at any width.
  columns: "split" | "single";
  // The preview before any `p`: "by-height" opens it unless a stacked list is
  // short, "closed" waits for `p`.
  previewDefault: "by-height" | "closed";
  // The share of a stacked column the list may take before it scrolls.
  listShare: number;
  // Whether a short stacked list hands the preview the rows it does not use,
  // rather than keeping a scrolling list's height.
  shrinkToCards: boolean;
}

export interface Surface {
  mode: AgentowerMode;
  // Refuses to start without TMUX in the environment.
  requiresTmux: boolean;
  // tmux's prefix key then `e` closes it, since a popup swallows every key.
  prefixCloses: boolean;
  escapeCloses: boolean;
  // Enter, or a click on the selected card: "close" exits and then jumps;
  // "stay" jumps at once, keeps running, and tells WezTerm (notifyJumped).
  onJump: "close" | "stay";
  // Where `p`'s choice is kept: the global tmux option the next popup starts
  // from, or this process only.
  previewMemory: "tmux-option" | "process";
  // The variable naming the pane the first frame selects and previews.
  fromPaneEnv: string | null;
  // The variable naming the tmux client a jump moves (`switch-client -c`).
  jumpClientEnv: string;
  // Whether the selection follows that client's pane, on every tick and on a
  // `--next` / `--prev` step's SIGURG.
  followsClient: boolean;
  // Appends the startup marks to ~/Library/Logs/agentower-startup.log.
  startupLog: boolean;
  layout: SurfaceLayout;
  RowLine: React.FC<RowLineProps>;
  fields: FieldPlacement;
}

const FOOTER = ["footer"] as const;
const CARD = ["card"] as const;
const BOTH = ["card", "footer"] as const;
const NOWHERE = [] as const;

export const SURFACES = {
  popup: {
    mode: "popup",
    requiresTmux: true,
    prefixCloses: true,
    escapeCloses: true,
    onJump: "close",
    previewMemory: "tmux-option",
    fromPaneEnv: "AGENTOWER_FROM_PANE",
    jumpClientEnv: "AGENTOWER_FROM_CLIENT",
    followsClient: false,
    startupLog: true,
    layout: {
      columns: "split",
      previewDefault: "by-height",
      // A long stacked list scrolls from here, so the preview it leaves is as
      // tall as it gets.
      listShare: 0.4,
      shrinkToCards: false,
    },
    RowLine: PaneRowLine,
    fields: {
      startup: NOWHERE,
      paneId: NOWHERE,
      target: NOWHERE,
      currentCommand: NOWHERE,
      currentPath: CARD,
      agent: FOOTER,
      status: BOTH,
      startedAtSec: FOOTER,
      cwd: CARD,
      worktreeBranch: CARD,
      subagents: CARD,
      prompt: CARD,
      sessionSummary: CARD,
      waitReason: BOTH,
      currentTool: CARD,
      sessionId: NOWHERE,
      lastTool: CARD,
      lastEditFile: CARD,
      lastActivityAtSec: FOOTER,
      currentToolSubject: CARD,
      lastToolSubject: CARD,
      lastToolError: CARD,
      contextUsedPct: BOTH,
      userLabel: CARD,
      background: BOTH,
      backgroundUntilSec: NOWHERE,
      repoName: CARD,
      worktreeName: CARD,
      repoSlug: NOWHERE,
      defaultBranch: NOWHERE,
      issueSlug: CARD,
      pr: BOTH,
      stopping: CARD,
      taskProgress: CARD,
    },
  },
  sidebar: {
    mode: "sidebar",
    requiresTmux: false,
    prefixCloses: false,
    escapeCloses: false,
    onJump: "stay",
    previewMemory: "process",
    fromPaneEnv: null,
    jumpClientEnv: "AGENTOWER_CLIENT_TTY",
    followsClient: true,
    startupLog: false,
    layout: {
      columns: "single",
      previewDefault: "closed",
      // The preview is opened on purpose, so the list keeps more of the column.
      listShare: 0.65,
      shrinkToCards: true,
    },
    RowLine: SidebarRowLine,
    fields: {
      startup: NOWHERE,
      paneId: NOWHERE,
      target: NOWHERE,
      currentCommand: NOWHERE,
      currentPath: CARD,
      agent: FOOTER,
      status: BOTH,
      startedAtSec: FOOTER,
      cwd: CARD,
      worktreeBranch: CARD,
      subagents: NOWHERE,
      prompt: CARD,
      sessionSummary: CARD,
      waitReason: FOOTER,
      currentTool: NOWHERE,
      sessionId: NOWHERE,
      lastTool: NOWHERE,
      lastEditFile: NOWHERE,
      lastActivityAtSec: FOOTER,
      currentToolSubject: NOWHERE,
      lastToolSubject: NOWHERE,
      lastToolError: NOWHERE,
      contextUsedPct: FOOTER,
      userLabel: CARD,
      background: FOOTER,
      backgroundUntilSec: NOWHERE,
      repoName: CARD,
      worktreeName: CARD,
      repoSlug: NOWHERE,
      defaultBranch: NOWHERE,
      issueSlug: CARD,
      pr: BOTH,
      stopping: CARD,
      taskProgress: NOWHERE,
    },
  },
} as const satisfies Record<AgentowerMode, Surface>;

// The task progress is read every tick, one session directory per pane, so a
// surface whose card does not draw it skips the reads.
export function drawsTaskProgress(surface: Surface): boolean {
  return surface.fields.taskProgress.includes("card");
}
