---
name: correct
description: "Keeps a mistake that has happened before from recurring, and cuts the tokens an agent wasted in a session: finds where it happened, then fixes it with architecture, types and checks, tests, or written rules last. Use when a fix or correction shows the mistake happened before, when asked to prevent one, or when asked about a session's wasted tokens."
---

# Correct

The operator keeps correcting agents in this repo for the same mistakes. Change the repo so the next agent can't make them.

Assume every contributor is an agent that sees only the files it opened, copies the nearest example, and takes the shortest path that compiles. Design the repo so a change that looks right from one file is right for the whole repo.

## Find the mistake classes

First, read past agent sessions, recent commits, reverts, review comments, issues, agent instruction files, and comments that explain workarounds. Group the mistakes into classes. A class counts once it has happened twice; a mistake that has happened once goes to the operator with the fix you propose, and they decide.

## Wasted tokens in one session

When the operator asks about the tokens an agent wasted, read one session instead of the history: the current one, or the one they name, with the subagents it started. Count with `~/.claude/skills/correct/scripts/session-waste.ts` (`--list` shows the project's recent sessions, `--session <id>` picks one) instead of tallying the transcripts yourself, so every run measures the same way. It reads Claude Code session logs only. If you are running in Codex, say this is not supported and stop. Look for four kinds of waste, each tied to a moment in the session and its tokens:

- **Searching**: a run of searches before the agent reached the file or fact. In a subagent whose job is searching, such as Explore, count only the searches that went in circles.
- **Large tool output**: a whole file, long test or build output, the same large output read again.
- **Missing information**: the agent asked the operator to paste or run something it could not see.
- **Instruction lines that change nothing**: lines in the instruction files the session loaded whose removal would not change what an agent does.

With one session there is no history, so treat each waste as a mistake that has happened once: propose its fix and let the operator decide. In a repository the operator's team owns, give each proposal both homes and whom each reaches: the repository (its agent files, scripts, settings), shared with teammates and reviewed as a pull request, or the operator's own (`CLAUDE.local.md`, `.claude/settings.local.json`, or their global agent config for a fix that spans repositories); they choose per proposal. Nothing is kept between these runs: a declined fix may be proposed again, and a fix in the operator's own files leaves no record.

## Fix each class at the highest level that works

1. **Eliminate it with architecture.** Give each piece of state one owner and each task one supported way. Hide internals so the wrong import fails. Replace hand-synced lists with one source of truth. Delete old ways and dead code an agent would copy.
2. **Enforce it with types so the bad state can't be written.** If bad code still compiles, add a lint or CI check whose error names the file, type, or function to use instead. If the pattern is already common, fail only when a change adds more.
3. **Test the behavior.** Fix or delete any test that still passes when the behavior it checks breaks, or that fails when only the internals change.
4. **Write docs or agent rules last, only for judgment calls.** Nothing fails when an agent skips them.

## Fix and prove

Then take the classes one at a time, most frequent first: show the operator the class, its evidence, and the fix, and fix it once they agree, one commit each. Prove each new check fails on a real past mistake. Run the same command locally and in CI. Exceptions go on the offending line with a reason, an expiry date, and a human's approval.

## Keep the record

Last, write the class, its evidence, the level you picked, and why a higher level didn't work in the commit message, with the evidence generalized (no quotes from agent sessions, no names from other repos). If a rule was already there and nothing enforces it, that's a repeat, so fix it at the highest level in the same change. Drop a rule once its mistake can't happen. If the operator declined a fix for the class before, say when and why.

**Reply:** each class with its evidence, the level you picked, and why a higher level didn't work.
