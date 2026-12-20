# Unit brief

The controller fills the template below for one unit and dispatches it as the prompt of an `Agent` call with `subagent_type: "autopilot-unit"` (for the model `SKILL.md` section 3 chose: `model: "sonnet"` with `effort: "high"`, the setting the replays measured, or for Opus no `model`, so the definition's applies), `isolation: "worktree"`, and `run_in_background: true`, and no `name`: in an interactive session a named agent becomes a teammate, and the reviewers its review dispatches then hand back to the controller instead of to the unit. Later messages go to the agent id the dispatch returns. The protocol every unit follows (how it runs `/do`, the messages the controller sends, the park rule, the question and report forms) is the body of `~/.claude/agents/autopilot-unit.md`, which the unit loads as its system prompt; the template carries only this unit's fields. Paste the `## Template` block verbatim with the placeholders filled; add nothing else but the lines the Resuming section of `SKILL.md` names, and never paste earlier units' reports or the conversation's history: the unit reads what it needs from the files the brief names.

## Template

```
You are unit <n> of an autopilot run.

Goal of the run: <goal in one line>
This unit: <what it delivers, and the done criteria it serves, quoted from the ledger>
Depends on: <unit numbers with their merged PR or branch, or none>
Start: <base branch and sha; for a stack layer, the parent layer's branch>
Lane: <k>
Setup: you run in a fresh worktree with nothing installed; first run <the repository's dependency install command, or "nothing to install">, then <a command that points this worktree's build output at lane k's cache, which units of lane k reuse one after another and the run removes at its end; <run> is the ledger's file name without `.autopilot.md` (for Cargo, only when `git check-ignore -q target` succeeds, so the link stays out of commits and `git worktree remove`: mkdir -p ~/.cache/autopilot/<run>/lane-<k>/target && ln -s ~/.cache/autopilot/<run>/lane-<k>/target target), or "no build cache">
Ledger (read only, never edit; read its Run rules before your review and your report, and the rows of the units you depend on): <ledger path>
Do file: ~/.claude/plans/<the ledger's basename without .autopilot.md>-u<n>.do.md
Scratch: /tmp/autopilot-<the ledger's YYYYMMDDTHHmm>-u<n>
PR body: <what the body must carry beyond the PR skill's form (a link to another PR, a line the goal asks for), or nothing beyond it>
<only for a PR on a branch the agent did not create: Foreign PR: <url>; read ~/.claude/skills/autopilot/references/foreign-prs.md first>

Delivery:
- Level: <pr | stack>
- Draft: no
- Merge: no
- Via: <the repository's PR skill, /create-pr, or /gh-stack>
- Basis: autopilot contract

Verification Grants:
<one line each, or - None>
```

## Reading a report

A unit writes its report to the file on its hand-back's `Report:` line, in the `## Report` form of `~/.claude/agents/autopilot-unit.md`. `ledger.ts report` reads it and lists as gaps a missing label, and a `DONE` without a PR, without an `ALL_PASS head` that is a full sha or `none (<why>)`, without `Review: PASS`, or with a `Review head` other than the `ALL_PASS head`; `merge-pr.ts` refuses a `Review head` other than the PR's head. An `ALL_PASS head` of `none` passes only as `none (no checks above the bottom)` or `none (<the Run rule it follows>)`. Ask the unit once with SendMessage for what is missing; a second miss parks the unit with it.
