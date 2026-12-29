---
name: no-prose
description: "Audit unstructured agent-facing prose, replace enforceable rules with code, types, lints, and tests, and prune remaining text by blinded ablation. Use for /no-prose."
disable-model-invocation: true
argument-hint: "[dir or files]"
---

# No prose

Audit unstructured agent-facing text in scope, replace enforceable rules with executable code, types, lints, or tests, and keep only prose that proves its value under blinded ablation.

Scope defaults to the repository root, or to the directories and files the caller names. Files the repository installs as agent configuration for every other repository (a user-level `CLAUDE.md` or `AGENTS.md`, user skills, text a hook injects) are out of scope: they act outside this repository, so its tasks cannot measure them.

## 1. Inventory and classify

List every unstructured agent-facing file in scope, including `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.claude/rules/**`, `.agents/rules/**`, `.claude/skills/**`, `.agents/skills/**`, and architecture or spec docs. When you are running in Claude Code, add the project's auto memory (`MEMORY.md` and the notes it indexes). For multi-file audits, record each file's byte size and total bytes before and after edits. Classify each individual claim, not just whole files, into restates code or types, mechanically enforceable, or irreducible judgment call.

## 2. Enforce first and delete dead prose

Apply the levels in the "Fix each class at the highest level that works" section of the **correct** skill before ablating any prose.

1. Delete claims that restate code, types, package scripts, or rules an existing linter or compiler check already enforces.
2. Convert remaining mechanically enforceable claims in scope into types, typed APIs, lints whose error messages name the replacement, or tests. Verify each new check fails on a real violation, then delete the replaced prose completely. Never leave duplicate prose beside the check.
3. Never delete an operational, runtime, or security rule based on a speculative sketch for code you did not inspect or edit. Keep operational, risk, and policy guardrails until real enforcing code exists and passes verification.
4. Shrink always-on root files such as `AGENTS.md`, `CLAUDE.md`, and `GEMINI.md` to concise survivors that checks cannot catch. Keep task-specific judgment calls in on-demand skills or path-scoped rules instead of moving them into always-on root files.

If zero prose survives Step 2, or if you are reviewing a single short file whose only survivors are concise unencodable operational or policy guardrails, stop here and reply concisely without adding an ablation section or byte-count ceremony. When the caller only asked for an audit and pruned files across multiple docs, close with a brief next-step pointer to Step 3 for the surviving prose instead of padding the reply with an unrun plan.

## 3. Run a blinded ablation eval on surviving prose

Follow the [replay pitfalls](../skill-design/references/replay-pitfalls.md) of the **skill-design** skill for isolation, cost, and blind grading whenever surviving prose remains to justify. Run the replicates with the agent you are running in: `claude -p`, `codex exec`, or `agy -p`. The pitfalls are written for `claude -p`; elsewhere, close the same reaches with that agent's own sandbox and deny settings.

A replicate measures only the text its agent loads. Before running, confirm which always-on files that is, and leave the lines of any other file out of the experiment.

1. Pick 1 or 2 representative real tasks from the repository, each with an objective rubric and automated stress or probe tests.
2. Pre-register the prune rule before running any arm. For example, drop the larger text set unless its median beats the smaller set by at least 2 points with no probe regressions.
3. Run 3 fresh isolated replicates per condition on clean commits that differ only in the text under test:
   - Condition A has the full current instructions and skills.
   - Condition B has domain-only instructions.
   - Condition C has minimal root instructions only, with zero skills and zero extra docs.
4. Audit every run's raw transcript for actual file opens and leaks. Distinguish files the agent actually opened from files merely sitting in the system prompt, and flag any cross-condition read of git history, sibling branches, or other runs.
5. Grade blinded diffs and built artifacts only. Strip branch names, commit SHAs, and agent notes before grading. Score with automated probe tests plus a separate judge model from a vendor other than the replicates', counterbalancing order for pairwise comparisons.

## 4. Report, prune by the rule, and encode failures

1. Report the scorecard across Conditions A, B, and C with medians, replicate spreads, probe pass rates, and byte sizes before and after.
2. List every doc and skill that was never opened, every leak or blinding defect found in transcripts or artifacts, and every case where extra text helped or hurt. Beside each doc and skill, give how many times this project's real sessions opened it, per agent, worktrees and subagents included:
   - Claude Code: `~/.claude/projects/`, in the directories named after the project's path and its worktrees' paths.
   - Codex: `~/.codex/sessions/` and `~/.codex/archived_sessions/` (some files are `.jsonl.zst`), matched by `cwd` in each file's first line.
   - agy: `~/.gemini/antigravity-cli/brain/<conversation_id>/.system_generated/logs/transcript_full.jsonl`, matched by `workspace_uris` in `~/.gemini/antigravity-cli/conversation_summaries.db`.

   That count is reported, not a reason to delete: sessions on other machines are not visible here.
3. Delete every always-on line the replicates loaded (such as root `AGENTS.md` or `CLAUDE.md`, `.claude/rules` without `paths`, `MEMORY.md`) that fails the pre-registered prune rule. Report the always-on files they did not load as unmeasured, and name the other agents that also read a file you pruned. Never rationalize keeping prose that missed the bar. A `MEMORY.md` line that fails is deleted with the note it indexes. The guardrails Step 2 keeps stay until code enforces them, with the `MEMORY.md` line that points to one. Skills and docs read only when needed are not deleted whole; Step 2 alone applies to them, because 1 or 2 tasks leave most of them unopened.
4. Convert every recurring failure mode seen across replicates into a test, type, or lint instead of adding new prose.
