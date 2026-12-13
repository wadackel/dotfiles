---
name: iterate-pr
description: Waits for a pull request's CI with a read-only script and gathers its failed checks, with facts about each, and its unresolved review feedback, for the agent to act on. Use to watch a PR's CI, fix its failures, or address its review comments.
argument-hint: "[<PR number or URL>]"
---

# Iterate on a PR

Run the script in this skill's directory, from any working directory:

```
scripts/watch-pr.ts [<number> | <url>] [--head <sha>] [--since <seen time>] [--limit <minutes>]
```

Without a PR it takes the current branch's. After a push, pass the sha you pushed as `--head`: GitHub shows a push on the PR some seconds late, and until then the checks it lists are the previous head's. It waits until every check has finished (45 minutes at most by default) and prints a report whose first line starts with the state. It writes nothing to GitHub or to the repository, so stopping it anywhere is safe, and running it again prints the state as it is then.

In Claude Code, start it with Bash's `run_in_background` and end your turn (in a subagent, without handing back): its completion wakes you with the report. Until then do not read its output file or wait for it in a loop, since a subagent's loop is moved to the background after three minutes and each look costs a turn. Elsewhere run it in the foreground, and run it again when the wait is cut off. While it runs, leave the PR alone: the report will hold what `gh` would show you meanwhile.

A report that is one line starting with `pass` means the PR needs nothing more: report its URL and the head from that line, and add that it is still a draft when the line says so (only `auto-pr` marks a draft ready). Anything else: read [references/acting-on-the-report.md](references/acting-on-the-report.md) and act on the report.

A report that read the PR's reviews ends its first line with `seen <time>`. Pass the latest such time as `--since` the next time you run it on the same PR, so review text you have already read comes back as one line per thread; leave it out after a compaction, when that text is gone from your context.
