// What a Claude pane is doing, kept as separate facts, and the one place that
// turns them into the status Agentower shows. A single status field that every
// event overwrote lost what it replaced: a question asked before a background
// task reported back, or a subagent's open dialog behind that question.

import { asksUser } from "../../tmux/shared/asks-user.ts";

export interface PaneFacts {
  // The main thread's turn: "" before any event, `failed:<error_type>` when an
  // API error ended it.
  turn: "" | "running" | "ended" | `failed:${string}`;
  // The dialog the main thread holds open: question, plan review, elicitation.
  dialog: string;
  // A turn ended in a question the user has not answered.
  openQuestion: boolean;
  // The user sent a message during the turn and no tool has finished since.
  // Claude Code hands such a message over once a tool finishes, or opens the
  // next turn with it, for which no UserPromptSubmit fires.
  unreadReply: boolean;
  // Claude Code raised idle_prompt since the turn ended.
  idlePrompt: boolean;
  // Pipe-sep agent ids with a permission dialog open.
  permissionAgents: string;
  // Pipe-sep live subagents.
  subagents: string;
  // What the last Stop left running, "" = nothing.
  background: string;
}

export interface ShownStatus {
  status: string;
  waitReason: string;
}

const waiting = (waitReason: string): ShownStatus => ({
  status: "waiting",
  waitReason,
});

export function deriveStatus(f: PaneFacts): ShownStatus {
  if (f.turn === "running" && f.dialog) return waiting(f.dialog);
  if (f.permissionAgents) return waiting("permission");
  if (f.turn.startsWith("failed:")) {
    return { status: "error", waitReason: f.turn.slice("failed:".length) };
  }
  if (f.turn === "running") return { status: "running", waitReason: "" };
  if (f.openQuestion) return waiting("question");
  if (f.subagents || f.background) return { status: "running", waitReason: "" };
  if (f.idlePrompt) return waiting("idle prompt");
  return { status: f.turn ? "idle" : "", waitReason: "" };
}

export interface FactEvent {
  event: string;
  // The event comes from a subagent.
  subagent: boolean;
  toolName: string;
  source: string;
  notificationType: string;
  errorType: string;
  lastMessage: string;
  // The prompt was submitted by Claude Code itself: a task reporting back, a
  // message from another agent, a schedule firing.
  selfResume: boolean;
  // The pane saw activity too recently for an idle_prompt to be about now.
  fresh: boolean;
}

// EnterPlanMode is absent: the approval pause happens at ExitPlanMode.
export const DIALOG_TOOLS: Record<string, string> = {
  AskUserQuestion: "question",
  ExitPlanMode: "plan review",
};

export type TurnFacts = Pick<
  PaneFacts,
  "turn" | "dialog" | "openQuestion" | "unreadReply" | "idlePrompt"
>;

const ENDED: TurnFacts = {
  turn: "ended",
  dialog: "",
  openQuestion: false,
  unreadReply: false,
  idlePrompt: false,
};

export function nextTurnFacts(f: TurnFacts, e: FactEvent): TurnFacts {
  switch (e.event) {
    case "SessionStart":
      return e.source === "compact" ? f : ENDED;
    case "UserPromptSubmit":
      return {
        ...ENDED,
        turn: "running",
        openQuestion: f.openQuestion && e.selfResume,
        unreadReply: f.turn === "running" && (f.unreadReply || !e.selfResume),
      };
    case "PreToolUse":
      if (e.subagent || !e.toolName) return f;
      return {
        ...f,
        turn: "running",
        dialog: DIALOG_TOOLS[e.toolName] ?? "",
        idlePrompt: false,
      };
    case "PostToolUse":
    case "PostToolUseFailure":
      if (e.subagent) return f;
      return {
        turn: "running",
        dialog: "",
        unreadReply: false,
        idlePrompt: false,
        openQuestion: f.openQuestion && !(e.toolName in DIALOG_TOOLS),
      };
    case "Stop":
      // The closing message was written before the reply was read, so whatever
      // it asks is not what the user is waited for: the next turn starts now.
      if (f.unreadReply) return { ...ENDED, turn: "running" };
      return {
        ...ENDED,
        openQuestion: f.openQuestion || asksUser(e.lastMessage),
      };
    // Stop does not fire for Escape, nor for a refused permission dialog.
    case "Interrupt":
      return ENDED;
    case "StopFailure":
      return {
        ...f,
        turn: `failed:${e.errorType || "error"}`,
        dialog: "",
        unreadReply: false,
      };
    case "Notification":
      switch (e.notificationType) {
        case "elicitation_dialog":
          return { ...f, turn: "running", dialog: "elicitation" };
        case "elicitation_complete":
        case "elicitation_response":
          return { ...f, dialog: "" };
        case "idle_prompt":
          return f.turn === "running" && e.fresh
            ? f
            : { ...f, turn: "ended", idlePrompt: true };
      }
      return f;
    default:
      return f;
  }
}
