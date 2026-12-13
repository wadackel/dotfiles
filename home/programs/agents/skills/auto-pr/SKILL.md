---
name: auto-pr
description: Opens a pull request and keeps fixing it until its CI passes and its review feedback is handled, create-pr followed by iterate-pr in one command. Use when asked to take a change all the way to a PR ready to merge.
argument-hint: "[draft] [ja]"
---

# Auto PR

Open the PR with the create-pr skill as `/create-pr no-watch <arguments>`: pass `draft` and `ja` through as they were given and add nothing else. `no-watch` keeps create-pr from watching CI itself, since the next step does.

Then, without waiting for the user, follow the iterate-pr skill on that PR until its state is `pass` and every review comment in the report is fixed, dismissed, or left for the user: fix what the report shows, push, and run its script again.

When the PR was opened with `draft`, that state is reached, and nothing was left for the user, mark it ready with `gh pr ready <number>`: that is what `draft` asks of this skill, a PR that stays a draft until CI and review are through. Then report the PR's URL, and each review comment you dismissed or left for the user, one by one with its URL.
