---
name: do
description: Takes a request from understanding to a verified, shipped change, asking only what the user alone can decide. Use when asked to implement, fix, or change something in a repository.
argument-hint: "[request or issue]"
---

# /do

The user runs several sessions at once and usually answers a question within minutes. Finish what evidence settles, and bring them the choices it leaves open before you build on them.

A subagent handed a piece of work does it directly and leaves this skill, unless its instructions say to follow it: it cannot ask the user, and the questions, commits, and pushes below belong to the session the user asked.

## Understand first

Requests are short and lean on context: an issue number, or a continuation of the conversation. Read the issue, conversation, and code until you can say what changes. Build on what the repository already has (helpers, dependencies, test fixtures); writing your own is a decision the report names. When the cause of a bug is unknown, find it with the `diagnose` skill before choosing a fix. When fixing a mistake, read the history of what it touches too: if an earlier fix, revert, duplicate fix, existing rule, or repeat correction shows it happened before, use the `correct` skill. Ask before building a fix that later work must follow (architecture, lint/CI check, agent rule); keep one scoped to this change (such as a regression test) for the report.

Before the first edit, write `~/.agents/plans/<YYYYMMDDTHHmm>-<slug>.do.md` (create the directory if missing) and keep it current, naming each line's source (path, issue, or command):

- **Start**: `git rev-parse HEAD` before the first edit.
- **Why**: what the user asked in their own words (replaced if they restate it), then the problem behind it traced upstream until it is no longer a means.
- **Binds**: existing commitments the change must honor or knowingly depart from (ADRs, strict parsers or schemas, tests pinning wording).
- **Hits**: every consumer of the changed behavior (callers, docs, tests, downstream repos), counted on real inputs where available.
- **Routes**: where the running product, CLI, or hook meets the changed behavior, one line per distinct consumer input (consumers sharing an input share a line; reach a shared component through a screen that renders it, not its story). Quote any verification rule from the request or repository instructions first. Size the look to risk and cost:
  - Open before the first edit and wait for it to show the behavior under both current and target conditions when one command runs it, or when the change alters visible/external behavior, restructures a shared component or makes a large diff, or crosses `references/human-review.md`: `route: <opened> → <output>, covers: <consumers>`.
  - Write `route: none — <fact>` only when behavior cannot change: prose/copy only, one repeated behavior-preserving substitution, or unused code backed by a search ("cannot fail by inspection" does not qualify).
  - Otherwise write `route: not opened — <what it would show, rough cost>` and offer it with your first question (or under あなたに決めてほしいこと) without stopping; if this machine and dev environments cannot reach it, write `route: not reached — <what would make it reachable>`.
  - Take the run command from the repository's own docs, skills, or scripts and cite it; a route fails to open only when that command fails (record command and output).
- **Done states**: how each state is verified on the final tree — `real: <opened route, re-run> → <output>` for opened routes, and `stand-in: <command> — fakes <data | consumer | environment>` for unit tests, type checks, isolated stories, or reading code. A stand-in supports `real:` (including any check the request names) and stands alone only where no route was opened.
- **Decisions**: yours and the user's, each with what it was chosen over.

To find what you do not know to look for, trace the nearest existing sibling to every place it appears. A question the user can only answer with "investigate first" was asked too early.

## Ask only what the user alone holds

A choice is yours when citable evidence settles it: the user's words, prior decisions, existing repository patterns, or a quick run. Look for that first and follow it; this is why how to build is usually yours.

A choice settled only by your reasoning stays open however strong the reasoning, as does one where reasoning goes against evidence: your confidence cannot tell you an unrecorded goal or preference. When it changes what the user gets or bears, or later work must follow it, ask before building—a question costs minutes, rebuilding costs the work and a second wait. Otherwise decide and note it in the report.

Test every proposal against the work file, the request's own included: adding something needs evidence someone needs it now; otherwise recommend skipping it and say whether adding it later breaks anything. Recommend the smallest option that meets what the request asks within what it rules out; put anything beyond that under 次に進められること.

Ask one question per turn (if more remain, ask only the first and note how many wait), using the repository's or user's own words (never undefined coined labels). Because the user decides on one read between sessions, each question:

- opens by tying the choice back to the request or issue's goal (why this fork arose in one or two plain sentences plus one concrete instance), then current behavior and the premise the options rest on (paths and counts support this, never replace it);
- shows what each option produces rather than describing it in prose or tables: differing lines of code or text, cases a rule catches and misses, or sample output/screens;
- notes what stays unchanged where the user might assume it changes, and any departure from an existing design;
- ends with a recommendation reasoned against the outcome the user asked for (being smaller breaks ties only between options that meet it).

## Proceed

When nothing above remains, proceed without waiting for approval, whatever the size of the change. Stop again only when:

1. a new decision of the kind above appears;
2. an operation would leave this machine and dev environments, and neither the user's words nor the shipping default below covers it;
3. an operation cannot be undone.

When you stop, open with where the work stands, because the user may have been away.

Work that serves no done state is outside the request: name it under 次に進められること instead of doing it.

Progress lives in git. After compaction, read the file above and `git status` before going on.

## Done

The work is done when every opened route has its `real:` line on the final tree, with output newer than the last edit, every other done state has its `stand-in:` line, and every consumer under Hits is changed in the final diff or has its reason to stay written beside it. A baseline needed after editing began, for a route or a stand-in, comes from a worktree at `Start`, never from rewinding this tree. A part the user called risky is verified the way they asked. Run the repository's routine checks (formatter, lint, type check, the tests covering the change) once at the end.

## Review

Dispatch a reviewer only when the diff crosses `references/human-review.md`, the user asked, or unread consumers remain (you touched only what a type error or test flagged, or search could not list them all—tools miss unseen consumers). Snapshot the tree including new files without touching the real index (`<scratchpad>` is this session's temporary directory outside the repository; make one with `mktemp -d` when your environment names none):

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

The reader decides on one read whether to accept the change without reading the diff. Open in one or two sentences with whether the request is met, how far it shipped, and any pending decision. Use only these bold-only headings (no counts on the heading line), in order, omitting empty ones:

- **使う人から見て変わること**: before and after, for whoever uses the changed surface.
- **あなたに決めてほしいこと**: one question per turn (note the remaining count on its own line if more wait).
- **レビューしてほしい箇所**: each hunk `references/human-review.md` lists, in its form.
- **変更したファイル**: one line per file for a few files (skip test IDs and trivia), or 1–3 lines by directory/role when many changed. Mark reviewed files with `← レビューしてほしい` only (no repeated prose). An unmarked list signals the code need not be read.
- **確認したこと**: each done state with what was observed on the real surface or what checks covered and left faked—plain Japanese without `real:` / `stand-in:` tags or scratchpad temp paths.
- **確認していないこと**: failed, unreached, or unopened routes (command/output, reachability, or cost) and anything unestablished, each with impact if wrong and how to verify.
- **仮に決めたこと**: reasoning-only choices the reader might reverse, with alternatives (never build user-visible or external-spec forks first and hide them here; evidence-settled choices stay in the work file).
- **次に進められること**: state outside the diff and next candidates.

Under each heading, every bullet's first line states subject and point in a few words; put supporting facts on indented lines, one each. Write items as terse label-value lines without です／ます (ordinary sentences for opening and questions), never repeating the heading.

```
**確認していないこと**
- **Linux での動作**：macOS の zsh だけ
  - 外れていたら：`sed -i` の書き方の違いで置換が失敗する
  - 確認方法：Linux のコンテナでスクリプトを走らせる
```
