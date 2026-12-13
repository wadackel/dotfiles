---
name: autopilot-next
description: Runs a large goal to merged PRs as /autopilot does, at about half the tokens per PR, with Opus planning each unit, Fable checking the plan, and Sonnet building it.
argument-hint: "[goal]"
disable-model-invocation: true
---

# /autopilot-next

Goal: $ARGUMENTS

Read `~/.claude/skills/autopilot/SKILL.md` in full and run it for this goal, with the changes below. Each change names the part of that skill it replaces. Everything else holds as written there.

## Why it differs

A PR costs the turns its agents take, times the context each turn reads again, plus what they write. Quality comes from understanding the code, judging direction for the user, review, and running the change where it runs.

This skill keeps those at the model and frequency /autopilot gives them. It spends less on the rest: typing the change, mechanical turns, contexts that keep growing, and rework after a PR is open. Three ideas follow from that:

- Judgment comes before building. A correction then costs a revised plan, not a fix, a re-review, and another CI run.
- Each agent starts from files, not from another agent's long context.
- A fact a script can establish is established by the script.

## Units (section 3, and the dispatch in `references/unit-brief.md`)

Each unit takes two dispatches, both with the brief from `unit-brief.md`, `isolation: "worktree"`, `run_in_background: true`, no `name`, and no `model`:

1. **Planner**: `subagent_type: "autopilot-next-planner"`. It hands back `PLAN` with the do file, or a question block like a unit's.
2. **Plan check**: described below.
3. **Implementer**: once the plan check is clear, `subagent_type: "autopilot-next-implementer"`. Its brief is the same brief with one line added after `Do file:`, `Plan check: <the advisor's notes, or none>`. It follows `autopilot-unit.md` and reports in its form, so its report is read as `unit-brief.md` says.

Write both agent ids into the row's Agent cell, planner first. TaskStop the planner once the plan check is clear.

An implementer that reports `BLOCKED` gets the advisor's hypothesis, as a unit does. When it reports `BLOCKED` a second time, the fallback is Opus doing the work itself: dispatch `autopilot-unit` with the same brief plus `Resume: read the do file and git status, as /do says after compaction`. A third `BLOCKED` parks the unit.

## Advisor (section 2)

**Plan check** replaces the Closing check as the advisor's look at every unit.

On `PLAN`, send the advisor:
- the unit's done criterion in the ledger's words, with any user answer quoted under it;
- the Run rules that bear on it;
- the do file path;
- the Decisions the planner listed.

The advisor's reply goes back to the planner:
- `VERDICT: FINDINGS` goes as `FINDINGS` with the numbered findings, and the planner revises the plan.
- A second `FINDINGS` goes to the implementer's brief as its `Plan check:` notes.
- `VERDICT: CLEAR` lets the implementer start.

The Check cell then reads `CLEAR (plan check)`, or `FINDINGS → CLEAR (plan check)`.

The Closing check runs only after a report that departs from the goal: `DONE_WITH_CONCERNS`, or a Decision marked `(goal)` that is not also `(advisor)` or `(user)`. It then follows section 2 as written, and its verdict replaces the Check cell's.

## Merge (section 4)

`merge-pr.ts` accepts `CLEAR (plan check)` in the Check cell as it accepts a closing check's `CLEAR`.
