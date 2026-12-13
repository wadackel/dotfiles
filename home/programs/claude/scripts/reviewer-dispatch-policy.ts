#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null

// PreToolUse hook: guard reviewer subagent dispatches.
// Rejects an Agent/Task dispatch to a reviewer subagent whose prompt does not
// carry the verdict rule. Measured over 774 recorded reviewer dispatches, only
// 24% carried the rule, and reviewers that were not told it returned PASS while
// listing blocker-severity findings in 45% of cases — the review then advanced
// past findings that were never fixed.
//
// The prose instruction in the review skill is what failed to land, so
// a stronger prose instruction is not the fix; this check is.
//
// It also rejects a named dispatch to an agent that bash-policy.ts restricts.

import { text } from "node:stream/consumers";

interface HookInput {
  tool_name: string;
  tool_input: { subagent_type?: string; prompt?: string; name?: string };
}

export const DO_TEMPLATE = "~/.claude/skills/do/references/reviewer-prompt.md";

/**
 * The reviewers that end in a PASS / FAIL verdict, listed explicitly. A `-reviewer$`
 * pattern would also catch `architect-reviewer`, which belongs to another
 * workflow and has no template to satisfy the check.
 * There are no language-specialist agents, so none needs guarding.
 */
export const GUARDED: ReadonlySet<string> = new Set([
  "code-reviewer",
  "security-auditor",
  "database-reviewer",
  "cloud-architecture-reviewer",
  "comment-reviewer",
  "breaker-reviewer",
]);

// Guarded reviewers whose agent definition has no Bash: they cannot run the
// `git diff` line the template shows, so the dispatch must carry the diff as a
// file path or inline hunks. Hand-copied from the `tools:` line of each
// home/programs/claude/agents/<name>.md; update both when an agent gains Bash.
const NO_BASH = new Set([
  "code-reviewer",
  "security-auditor",
  "comment-reviewer",
]);
type Missing =
  | "a diff file path"
  | "the read-only sentence"
  | "the workspace sentence";
const READ_ONLY_SENTENCE = /do not create, modify, or delete files/i;
// The breaker runs commands, so it cannot promise to write nothing; what it
// promises instead is where it writes.
const BREAKER = "breaker-reviewer";
const WORKSPACE_SENTENCE =
  /write only inside the breaker worktree and your temp directory/i;
const DIFF_REFERENCE = /\.gate\.diff\b|^diff --git /m;

/**
 * The agents bash-policy.ts restricts by the `agent_type` of a Bash call. A dispatch
 * with a `name` runs as an in-process teammate whose `agent_type` is that name, so
 * none of those rules applied: a named exploratory-session ran `launchctl list`
 * that the same agent without a name was refused (Claude Code 2.1.346).
 */
export const SHELL_RESTRICTED: ReadonlySet<string> = new Set([
  "breaker-reviewer",
  "exploratory-session",
]);

export function namedDispatchMessage(subagentType: string): string {
  return [
    `[reviewer-dispatch-policy] ${subagentType} dispatched with a name.`,
    "",
    "A named dispatch runs as a teammate that bash-policy cannot tell apart from",
    `other agents, so the command rules for ${subagentType} would not apply.`,
    "Dispatch it again without `name`.",
  ].join("\n");
}

/** Subagent types whose dispatch must carry a verdict rule. */
export function isReviewerAgent(subagentType: string | undefined): boolean {
  if (!subagentType) return false;
  return GUARDED.has(subagentType);
}

/** The review templates of /do end their VERDICT line with "FAIL otherwise". */
export function hasVerdictRule(prompt: string | undefined): boolean {
  if (!prompt) return false;
  return /FAIL otherwise/i.test(prompt);
}

/**
 * Second requirement: a reviewer without Bash needs the diff in the prompt, the
 * breaker needs the workspace sentence, and any other reviewer with Bash needs
 * the template's read-only sentence.
 */
export function missingRequirement(
  subagentType: string,
  prompt: string | undefined,
): Missing | null {
  if (!prompt || !/FAIL otherwise/i.test(prompt)) return null;
  if (NO_BASH.has(subagentType)) {
    return DIFF_REFERENCE.test(prompt) ? null : "a diff file path";
  }
  if (subagentType === BREAKER) {
    return WORKSPACE_SENTENCE.test(prompt) ? null : "the workspace sentence";
  }
  return READ_ONLY_SENTENCE.test(prompt) ? null : "the read-only sentence";
}

export function requirementMessage(
  subagentType: string,
  missing: Missing,
): string {
  const line = missing === "a diff file path"
    ? "  Diff file: <scratchpad>/<plan-slug>.gate.diff   (or paste the diff so a `diff --git` hunk is in the prompt)"
    : missing === "the workspace sentence"
    ? "  Workspace: write only inside the breaker worktree and your temp directory."
    : "  Read-only: run only commands that read (git diff / show / log, rg, sed -n, cat, ls); do not create, modify, or delete files.";
  return [
    `[reviewer-dispatch-policy] ${subagentType} dispatched without ${missing}.`,
    "",
    "Add this line to the prompt (it comes from the review template of /do):",
    line,
  ].join("\n");
}

export function denialMessage(subagentType: string): string {
  return [
    `[reviewer-dispatch-policy] ${subagentType} dispatched without the verdict rule.`,
    "",
    "The prompt must state how PASS and FAIL are decided. Load the template and",
    "paste its block verbatim — do not summarise it and do not rewrite the",
    "VERDICT line:",
    `  ${DO_TEMPLATE}`,
    "For breaker-reviewer, use the breaker-prompt.md beside it.",
  ].join("\n");
}

// --- Entry point ---

if (import.meta.main) {
  const input: HookInput = JSON.parse(await text(process.stdin));

  if (input.tool_name !== "Agent" && input.tool_name !== "Task") {
    process.exit(0);
  }

  const subagentType = input.tool_input?.subagent_type;
  if (
    subagentType && SHELL_RESTRICTED.has(subagentType) && input.tool_input?.name
  ) {
    console.error(namedDispatchMessage(subagentType));
    process.exit(2);
  }
  if (!subagentType || !isReviewerAgent(subagentType)) process.exit(0);
  const prompt = input.tool_input?.prompt;
  if (!hasVerdictRule(prompt)) {
    console.error(denialMessage(subagentType));
    process.exit(2);
  }
  const missing = missingRequirement(subagentType, prompt);
  if (missing !== null) {
    console.error(requirementMessage(subagentType, missing));
    process.exit(2);
  }
  process.exit(0);
}
