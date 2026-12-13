# Foreign PRs and stack fallbacks

Read by an autopilot unit whose brief names a PR on a branch the agent did not create, and by the controller when `/gh-stack` cannot build a stack. Everything else about a unit is in `~/.claude/agents/autopilot-unit.md` and `unit-brief.md`.

## A PR on a branch the agent did not create

Renovate, Dependabot, another person's: never push to that branch, and merge its PR without `--own-branch` or `--delete-branch`, so the merge script never rebases it. Review the bot's change with `## Review` of `~/.claude/skills/do/SKILL.md`, taking the merge base (`git merge-base origin/<base> HEAD` after `gh pr checkout`) as the start, since the agent has no commit of its own to start from. `/iterate-pr` reports what it finds there and pushes nothing, because the PR's author is not the user.

When the PR needs a change, commit it on the agent's own branch cut from the bot's branch, open that PR with `gh pr create --base <bot's branch>`, its title and body revised with the writing skill and laid out on the repository's PR template as create-pr does, and run `/iterate-pr` on it; not `/auto-pr`, whose `/create-pr` always targets the default branch and rebases onto it, which would replace the bot's PR. The controller merges it only once the bot's branch is current, because a branch carrying the agent's commit is one the bot no longer rebases. When that PR gets no checks (iterate-pr reports `none`, CI limited to PRs against the trunk), it merges on the review's PASS: it lands only on the bot's branch, and the bot's PR still needs its own passing report on the combined change before anything reaches the trunk.

The bot rebases its own branch, so for an out-of-date bot branch wait until the bot's next run (its schedule window, when the repository sets one); if the branch has not moved by then, park the unit with the alternative that keeps the bot's PR: the `stop-updating` label plus a push by the user. Do not replace the bot's PR with a new one against the base: the bot's PR is where its changelog and its later updates live.

Such a PR is never put in a stack, and neither is a PR that targets such a branch, because `gh stack` pushes, syncs, and rebases every branch of the stack with force.

## Stack fallbacks

- **Stacked PRs unavailable** (`/gh-stack` exits 9): run `gh stack unstack --local`, change the ledger's PR shape to own PRs, and dispatch each dependent unit only after the unit it depends on is merged, with its branch moved onto the base by `git rebase --onto origin/<base> <parent branch>`. If that merge is not granted, the dependent unit waits behind the parked merge.
- **Parent merged before the layer exists**: `gh stack` cannot extend a fully merged stack. Start the dependent unit on the trunk instead, as a new stack when another unit will stack on it and as its own PR otherwise, and update the ledger's PR shape.
- **No checks above the bottom**: a layer above the bottom whose iterate-pr report says `none` waits until it becomes the bottom instead of being parked, because some repositories run CI only on PRs against the trunk.
