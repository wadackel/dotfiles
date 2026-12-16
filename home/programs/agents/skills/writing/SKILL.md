---
name: writing
description: Makes a document meant for other people (a PR description, an Issue, a design doc, an internal document, a README, a commit message or a code comment) clear and concise for a reader who never saw the conversation. Use when writing or revising one, when asked to make text readable, shorter, or less AI-sounding, or to audit writing.
---

# Writing

Clarity here means: a reader who never saw the conversation reads the text once,
understands it, and can act on it. For deliverables (PR descriptions, Issues,
design docs, specs, internal documents, READMEs, commit messages, code
comments), a sentence that depends on session context ("implemented in Deno as
requested") fails before wording even starts.

Japanese deliverables are written for **software engineers**, optimized for
fast scanning: short direct sentences, compact bullets or tables, and the
established katakana and technical terms engineers actually use (`フィールド`,
`デフォルト`, `ウィンドウ`, `ツール`, `キュー`, `モック`).

Work in three parts, in order:

1. **Pass 1 (Scope and residue)** — select what the reader needs to decide or
   act, and remove or convert conversation residue before polishing wording.
2. **Pass 2 (Readability)** — compress redundant prose, structure for scanning,
   and fix unnatural Japanese wording.
3. **Source check** — confirm the remaining text preserved exact facts,
   conditions, and uncertainty without inventing anything.

The binding chat-reply norms live in the `concise` output style
(`~/.claude/output-styles/concise.md`). Load this skill for deliverables or
when asked to make text readable or shorter — not on routine status reports or
test summaries unless asked.

## Modes

What was handed over decides the mode and output:

- **Draft** — write a deliverable from the work. Follow the core focus in
  Pass 1; read [references/document-types.md](references/document-types.md)
  when drafting a new long-form Design doc, Incident review, or README. Output
  only the deliverable, or write it where it goes.
- **Revise (file path or pasted text)** — edit the file in place, or output
  the revised text. When text is already clear, natural, and free of residue,
  leave it unchanged rather than rewording just to produce edits. If Pass 1
  deleted or moved material statements, add a 1–3 line note of what moved
  where; omit it otherwise (for in-place edits with nothing deleted, confirm
  in one line without repeating the body).
- **Revise (the previous reply)** ("もっと簡潔に" about what was just said) —
  output the revised reply only. Skip Pass 1; no note.
- **Audit** — return a short list of rewrite candidates with one example each,
  and do not edit any file.

Never open or close with process commentary ("I removed…",
"表現のみ修正しました", "確認事項があれば…"). When revising inside a repository
template or Issue form, keep template headings, form labels, checklist wording,
and HTML comments intact.

## Pass 1: Scope and residue

Applies to deliverables read outside the conversation. Skip for replies and
dialogue-history audits. **An explicit user request about structure or content
always wins** (for example, "omit the conclusion and keep the full PR list").

Before polishing prose, decide what belongs in the document for a reader who
never saw the conversation:

- **Core focus by document type**:
  - **PR**: what changed and why at the level of behavior, interfaces, and data
    — not a file-by-file list the diff already shows.
  - **Issue**: current state, repro or done-state from the user's side, and
    what is out of scope — omit how to build it unless asked.
  - **Report / proposal**: conclusion or decision needed first, then key
    evidence and open questions.
- **Drop** (neither body nor `<details>`):
  - **Conversation residue**: prompt echoes ("as requested"), review history,
    and agent workflow vocabulary (option letters, step/decision numbers, check
    IDs, units, skill/reviewer names, `gate`). Production constraints shape the
    work silently instead of being announced.
  - **Non-decision details**: diff-obvious file lists and internal constants or
    timeouts in PRs, rejected exploration paths and auxiliary breakdown tables
    that do not change the conclusion in reports, and duplication with headings
    or sibling sections.
- **Park in `<details>` or link to a file path (raw data only)**: exhaustive
  item lists, raw logs, or long command outputs that back up a claim without
  needing to be read up front. Never hide spec conditions, exceptions,
  acceptance criteria, or Verification summaries inside `<details>`.

### Converting residue and code comments

Residue often carries a fact the reader needs: delete it, move it to the commit
message or PR body, or rewrite it into the verifiable technical reason (in PR
bodies and commit messages, change rationale and issue links like `closes #123`
are audience content).

- 「案 B で実装」 → 「設定ファイルを分けず 1 つのまま読む構成で実装」
- 「gate を通過」 → 「テストとレビューを通過」 (only when verifiable; else delete)
- `This script is implemented in Deno as required.` → `Running it requires Deno 2.x.`

In code comments, keep legitimate why-not comments untouched; convert
conversational attribution into the technical reason only when verifiable from
the code, otherwise delete it (`// Uses the JSON parser instead of regex, as
the user requested` → `// Regex breaks on escaped quotes in strings; use the
JSON parser for token boundaries.`).

## Pass 2: Readability

Cut aggressively without losing substance. A human reader scans first and reads
details only where needed; every extra word or repeated fact adds cognitive
load.

### Conciseness and scannability

- **Cut heading and sibling duplication**: omit what the parent heading or an
  adjacent section already states (under `確認していないこと`, omit `未確認`).
- **Cut throat-clearing and meta-narration**: drop `現状の問題は次のとおり。`,
  `変更した内容は次のとおり。`, `この文書は〜を記録したもので、〜。`. Start
  directly with the list, table, or state (`状態: 未実装`).
- **Drop false contrasts**: state Y directly instead of `X ではなく Y` unless
  correcting a misconception the reader actually holds.
- **Tighten wordy predicates and nominalizations**: `〜を行う` → `〜する`,
  `〜することができる` → `〜できる`, `〜することにした` / `〜となっている` /
  `〜という形にする` → direct verb or noun phrase.
- **Structure prose walls**: convert 3+ items, values, or mappings into a
  compact table or `項目: 要点` bullets instead of a multi-line sentence.
- **Keep bullets crisp**: prefer terse noun phrases (`体言止め`) and
  `ラベル: 要点` over full sentences repeating verbs on every line. Expand a
  fragment only when an outside reader cannot tell what happened
  (`3 UF2 exit 0` → `UF2 3 件のビルド成功（exit 0）`); put raw command output
  in a code block and state only the conclusion.
- **One thought per sentence**: break up sentences with 3+ comma-chained
  clauses or chained/nested parentheticals.

Illustrative before/after pairs (not fixed templates):

| Before | After |
|---|---|
| 現状の問題は次のとおり。同じ値や式が複数の場所に書かれている。入力画像の上限 4 枚と生成枚数の上限 16 枚はサーバーと画面に、明度の保持の既定値 0.8 はサーバー・Python・画面に、チャットサーバーのポート 8081 は `server.ts` と `justfile` にある。 | 同じ定数が複数箇所に重複している（入力上限 4 枚・生成上限 16 枚: サーバー / 画面、明度保持デフォルト 0.8: サーバー / Python / 画面、チャットポート 8081: `server.ts` / `justfile`）。※ 項目が多い場合は表にする |
| （`## 確認していないこと` 配下）複数ディスプレイ環境での挙動は未確認。 | 複数ディスプレイ環境での動作 |
| 変更した内容は次のとおり。押した WezTerm の窓の tmux クライアントを動かすように実装を行う。 | 押した WezTerm ウィンドウの tmux クライアントを操作するよう変更 |
| `3 UF2 exit 0` | UF2 3 件のビルド成功（`exit 0`） |

### Vocabulary: Japanese as software engineers write it

Write for Japanese software engineers, not a general-public pamphlet.
Translating established software terms into paper-form single kanji or folksy
native words forces engineers to mentally back-translate every sentence.

- **Keep as written**: code identifiers (types, fields, APIs), commands, paths,
  product/skill names, acronyms, and machine-contract labels
  ([references/protected-terms.md](references/protected-terms.md)). Translating
  type or field names into Japanese blurs what is a real code identifier vs
  explanatory prose.
- **Use established katakana engineering terms**: write `フィールド`,
  `デフォルト`, `ウィンドウ`, `ツール`, `リクエスト`, `キュー`, `モック`,
  `バックエンド`, `パラメータ`, `スキーマ`, `ステータスバー`, `ラベル`,
  `バッジ`, `バージョン` — not paper-form single kanji (`欄`, `既定`, `窓`,
  `帯`, `札`, `版`, `印`) or folksy native paraphrases (`道具`, `順番待ち`,
  `偽の〜`, `つなぎ方`, `置き場`, `持ち主`, `確かめ`, `直し`, `手当て`).
  Keep natural fixed compounds where they fit (e.g., `空欄`, `窓口`).
- **No glosses on standard engineering terms**: never explain terms every
  engineer knows (`バックエンド（モデルを実行する環境）`). Add a 5–10
  character gloss only at first use of genuinely uncommon domain or
  project-specific jargon (`Goodhart 化（指標が目的化すること）`).
- **Keep ordinary Sino-Japanese verbs**: `確認する`, `使用する`, `修正する`,
  `連携する`, `検証する` (not `確かめる`, `直す`, `つなぎ方`).
- **No inflated nouns or vague metaphor verbs**: replace `正本`, `台帳`,
  `関門`, `契約` (unless official) with the concrete role (`基準ファイル`,
  `一覧`, `最終レビュー`, `ルール`), and replace body/person metaphors with
  the actual operation.
- **English in running Japanese prose**: turn ordinary English nouns/verbs into
  the established katakana or Japanese term (`この task は` → `このタスクは`),
  without stray spaces around katakana. Keep headings, table labels, and
  referenced keys as written; when a rendering reads awkwardly, keep English.

Illustrative pairs (pick what fits the sentence):

| Before | After |
|---|---|
| レシピ固有の欄はスキーマから生成する | レシピ固有のフィールドはスキーマから生成する |
| 既定のステップ数 / 組織の既定 | デフォルトのステップ数 / 組織デフォルト |
| テストは偽の バックエンド を使って行う | テストではモックバックエンドを使う |
| ジョブの順番待ち（複数の依頼を積んでおく機能） | ジョブキュー |
| 起動時に存在を確かめ、前の版と比較する | 起動時に存在を確認し、前バージョンと比較する |
| 判定で重なれば人のレビューに倒す | 判定が重なった場合は人のレビューに回す |
| アプリが 47800 番を握っていた | アプリが 47800 番ポートを使用していた |
| データが静かに壊れる | エラーを出さずにデータが不整合になる |

### Register and titles

- **Register**: keep prose consistent (`です・ます` or `である`, matching the
  repository); `体言止め` in bullets pairs naturally with either, without
  mixing plain-verb endings (`〜した`, `〜する`) into `です・ます` prose.
  Replace spoken filler (`〜けど`, `〜なので`, `〜みたいな`) with written forms
  (`〜が`, `〜ため`, `〜のような`), without climbing into officialese
  (`〜において`, `〜に関して`, `〜を実施する` → `〜で`, `〜について`, `〜する`).
- **PR and Issue titles**: state the one change or problem plainly; details,
  conditions, and verification belong in the body.

## Source check

Pass 1 decides whether an item earns its place for the reader; Source check
ensures what remains keeps its exact meaning. Run before output or publication:

- **Claims against the change**: in a PR body, every stated change is in the
  diff, and no material behavior change is left out. Describe the final state,
  not revision history.
- **Meaning after shortening**: compare against the source on negation,
  exceptions, conditions, certainty (`予定`, `〜と考えられる`, `〜の可能性がある`),
  numbers, units, scope (`すべて`, `一部`, `〜まで`), and who does what.
  Restore any lost nuance — shortening tends to raise certainty silently.
- **No invention**: include a technical reason only when verifiable from the
  code or source at hand (otherwise delete it), and never invent unspecified
  files, values, or owners.

## Auditing

Run `~/.claude/scripts/writing-metrics/lint.ts <file.md> [--json]` (exit 0
regardless of findings; 1 on input error) and judge each finding against the
rules above. Also check Pass 1 scope/residue, redundancy, and awkward native
renderings the lint does not flag; extend `Additional allowlist` in
[references/protected-terms.md](references/protected-terms.md) for real-entity
false positives. Corpus-wide transcript scripts live in the same directory.
