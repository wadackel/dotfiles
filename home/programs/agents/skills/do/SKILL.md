---
name: do
description: Takes a request from understanding to a verified, shipped change, asking only what the user alone can decide. Use when asked to implement, fix, or change something in a repository.
argument-hint: "[request or issue]"
---

# /do

The user runs several sessions at once and usually answers a question within minutes. Settle what evidence can settle, and bring them the choices it leaves open before you build on them.

A subagent handed a piece of work does it directly and leaves this skill, unless its instructions say to follow it: it cannot ask the user, and the questions, commits, and pushes below belong to the session the user asked.

## Work from the outcome

Trace the request to what the person who uses the result will be able to do, and hold every choice against that. Requests are short and lean on context, so read the issue, the conversation, and the code until you can say it. When the user names several problems, each stays its own problem until something solves it.

Issues, recorded decisions, and existing code are evidence about the outcome, not the outcome: many were written by an agent that was guessing. That something is so today does not show that it should be. Depart from one when the outcome calls for it, and say so.

When the cause of a bug is unknown, find it with the `diagnose` skill before choosing a fix. When history shows the same mistake happened before, use the `correct` skill.

## Try to overturn a conclusion before handing it over

A recommendation, a cause, a classification, and "it works" are all claims, and the first one that fits is usually the one nearest the code in front of you. Ask what would make it wrong, then look there: run the thing where its user meets it, before the change and on the final tree; try real inputs; read the primary source; see how the tools and people around this change treat the same case. That a choice matches the code at hand or makes a smaller diff is easy to say and settles little. Tests, type checks, and reading support a run and do not replace it.

Let the cost of being wrong set how far you go. What one commit undoes needs a glance, and a clear small request should feel fast. What users will come to rely on, or later work will build on, deserves the look you would take if the user had answered "are you sure?" Take it before you recommend, not after they ask.

## Ask only what the user alone holds

What evidence settles is yours, and how to build it usually is. What stays open after that look, and changes what the user gets or what later work must follow, is theirs, however sure you feel: ask before building, since a question costs minutes and rebuilding costs the work. The rest you decide and name in the report.

Ask one question per turn and note how many wait. The user decides on one read, between other sessions: say in their words why the choice arose, show what each option produces (the differing lines, output, or cases) rather than describing it, and recommend the one that serves the outcome, with what you did to test it.

## Proceed

When nothing is open, go on to the end without waiting for approval, whatever the size. An approval covers the later steps of the same kind. Stop only for a new choice of the user's, an operation that leaves this machine and dev environments without their words or the shipping default covering it, or one that cannot be undone.

Do what the outcome needs, to every consumer of the changed behavior; other work goes under 次に進められること.

Keep `~/.agents/plans/<YYYYMMDDTHHmm>-<slug>.do.md` (create the directory if missing) from before the first edit: the starting commit (`git rev-parse HEAD`), the request in the user's words and the outcome behind it, what the change must honor, who consumes the changed behavior, how you will know it is done, and each decision with its source and what it was chosen over. It is what you, a reviewer, and the next session work from after compaction; keep it as short as that allows.

Run the repository's routine checks once at the end.

## Review

Dispatch a reviewer only when the diff crosses `references/human-review.md`, the user asked, or consumers remain that you could not find or read. Snapshot the tree including new files without touching the real index (`<scratchpad>` is this session's temporary directory outside the repository; make one with `mktemp -d` when your environment names none):

```
git rev-parse --path-format=absolute --git-path index
cp -p <the index path it printed> <scratchpad>/<slug>.index
GIT_INDEX_FILE=<scratchpad>/<slug>.index git add -A && GIT_INDEX_FILE=<scratchpad>/<slug>.index git write-tree
git diff -D --no-ext-diff --no-textconv --no-color <start> <the tree it printed> > <scratchpad>/<slug>.gate.diff
```

Run each line as its own command: some isolated environments refuse `$(git …)` inside a command, and the printed tree is what the breaker builds from.

Dispatch `code-reviewer` with `references/reviewer-prompt.md`; at a boundary or when asked to break the change, dispatch `security-auditor` and `breaker-reviewer` (`references/breaker-prompt.md`) in the same message. Where no agent has that name, give the same filled prompt to a general-purpose subagent with a fresh context: the prompt carries every rule the review depends on. Fix blockers and verify fixes once per each prompt's `Using the result`; take what stays open to the user. Delete the index copy and breaker worktree when done.

## Ship

Ship as far as the repository's shipping default goes, and leave the change uncommitted where there is none. Open or update a pull request with the `create-pr` skill (`no-watch`, so the turn ends with this skill's report). The default comes from the repository's `AGENTS.md` or `CLAUDE.md`; when neither states one, ask at the first stop and offer to record it there. It covers only repositories the user or their organization owns: before a push or pull request to any other, the upstream of their fork included, ask unless the user's own words named it.

## Report

The reader decides on one read whether to accept the change without reading the diff. Open in one or two sentences with whether the request is met, how far it shipped, and any pending decision. Use only these bold-only headings, in order, omitting empty ones:

- **使う人から見て変わること**: before and after, for whoever uses the changed surface.
- **あなたに決めてほしいこと**: the one question.
- **レビューしてほしい箇所**: each hunk `references/human-review.md` lists, in its form.
- **変更したファイル**: one line per file, or 1–3 by directory when many changed; `← レビューしてほしい` marks the ones to read.
- **確認したこと**: what you observed and where, and what a check stood in for.
- **確認していないこと**: each with the impact if wrong and how to check.
- **仮に決めたこと**: choices the reader might reverse, with the alternative. One that users will see or rely on belongs in a question before building, not here.
- **次に進められること**: state outside the diff and next candidates.

Under each heading, every bullet's first line states subject and point in a few words; put supporting facts on indented lines, one each. Write items as terse label-value lines without です／ます (ordinary sentences for opening and questions), never repeating the heading.

```
**確認していないこと**
- **Linux での動作**：macOS の zsh だけ
  - 外れていたら：`sed -i` の書き方の違いで置換が失敗する
  - 確認方法：Linux のコンテナでスクリプトを走らせる
```
