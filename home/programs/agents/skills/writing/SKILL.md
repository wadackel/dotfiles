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

1. **Pass 1 (Residue)** — remove or convert what does not belong to the reader,
   so no effort is spent polishing sentences about to be deleted.
2. **Pass 2 (Readability)** — compress redundant prose, structure for scanning,
   and fix unnatural Japanese wording.
3. **Source check** — confirm shortening did not drop facts, conditions, or
   uncertainty.

The binding chat-reply norms live in the `concise` output style
(`~/.claude/output-styles/concise.md`). Load this skill for deliverables or
when asked to make text readable or shorter — not on routine status reports or
test summaries unless asked.

## Modes

What was handed over decides the mode and output:

- **Draft** — write a deliverable from the work (PR body, Issue, design doc,
  spec). Read [references/document-types.md](references/document-types.md) for
  section order, write with both passes in mind, then run the source check.
  Output only the deliverable, or write it where it goes.
- **Revise, file path given** — edit the file in place. Output only a short
  list of sentences Pass 1 deleted or moved (with destination, e.g. "→ commit
  message"). When nothing was deleted or moved, reply in one line that the file
  was revised. Do not repeat the body.
- **Revise, text pasted** — output the revised text, then the same short Pass 1
  list (omit the list completely when nothing was deleted or moved).
- **Revise, the previous reply** ("もっと簡潔に" about what was just said) —
  output the revised reply only. Skip Pass 1; no list.
- **Audit** — a dialogue history or a request for findings rather than a
  rewrite. Return a short list of rewrite candidates with one example each, and
  do not edit any file.

The Pass 1 list covers only deletions and moves — never in-place conversions or
Pass 2 wording/brevity edits. Never open or close with process commentary
("I removed…", "表現のみ修正しました", "確認事項があれば…"): the reader asked
for the deliverable, not narration. When revising inside a repository template
or Issue form, keep template headings, form labels, checklist wording, and HTML
comments intact.

## Pass 1: Residue

Applies to deliverables read outside the conversation. Skip for replies and
dialogue-history audits.

Test every conversation-derived statement with one question: **would this read
naturally to someone who never saw the conversation?** Classify into:

1. **Audience content** — facts the reader needs. Keep.
2. **Production guidance** — constraints that shaped the work. Apply them in
   structure, scope, and defaults; do not announce them.
3. **Residue** — prompt echoes, review history, and agent workflow vocabulary
   (option letters, step/decision numbers, check IDs, units, skill/reviewer
   names, `gate`). Remove or relocate.

Say what was decided or verified instead of naming workflow artifacts:
「案 B で実装」 → 「設定ファイルを分けず 1 つのまま読む構成で実装」,
「gate を通過」 → 「テストとレビューを通過」 (only when verifiable from the
source; otherwise delete).

### Conversion, not deletion

Residue often carries something the reader needs. Convert without changing
technical meaning:

- Three destinations: delete it; move it to the commit message or PR body; or
  rewrite it into the verifiable technical reason and keep it in place.
- In PR bodies and commit messages, change rationale, review context, and issue
  links (`closes #123`) are audience content. Residue there is only prompt
  echoes ("as requested") and internal session labels.
- Example: `This script is implemented in Deno as required (Bash is not used).`
  → `Running it requires Deno 2.x.`

### Code comments

A legitimate why-not comment (rejected alternative, non-obvious invariant,
workaround for a known bug) stays untouched. Judge content, not surface words
like "user" or "request". Convert conversational attribution into the technical
reason only when verifiable from the code; otherwise delete it.

- Bad: `// Uses the JSON parser instead of regex, as the user requested`
- Good: `// Regex breaks on escaped quotes in strings; use the JSON parser for token boundaries.`

## Pass 2: Readability

Cut aggressively without losing substance. A human reader scans first and reads
details only where needed; every extra word or repeated fact adds cognitive
load.

### Conciseness and scannability

- **Cut heading and sibling duplication**: never repeat what the parent heading
  or an adjacent section already says (under `確認していないこと`, omit
  `未確認`; do not state the same exclusion in both `決めたこと` and `範囲外`).
- **Cut throat-clearing and meta-narration**: drop `現状の問題は次のとおり。`,
  `変更した内容は次のとおり。`, `目的は次の 2 つである。`, `この文書は〜を記録したもので、〜。`.
  Start directly with the list, table, or state (`状態: 未実装`).
- **Tighten wordy predicates and nominalizations**: `〜を行う` → `〜する`,
  `〜することができる` → `〜できる`, `〜することにした` / `〜となっている` /
  `〜という形にする` → direct verb or noun phrase.
- **Structure prose walls**: when a sentence or bullet lists 3+ items, values,
  or mappings (setting → location, option → tradeoff), convert it into a
  compact table or `項目: 要点` bullets instead of a multi-line sentence.
- **Keep bullets crisp**: in bullet lists, terse noun phrases (`体言止め`) and
  `ラベル: 要点` are preferred over full sentences repeating verbs on every
  line. Expand a short fragment only when a reader outside the conversation
  cannot tell what happened (`3 UF2 exit 0` → `UF2 3件のビルド成功（exit 0）`);
  for raw command output, put the output in a code block and state only the
  conclusion.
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

- **Keep as written**: identifiers, commands, paths, product/skill names,
  acronyms, and machine-contract labels
  ([references/protected-terms.md](references/protected-terms.md)).
- **Use established katakana engineering terms**: write `フィールド`,
  `デフォルト`, `ウィンドウ`, `ツール`, `リクエスト`, `キュー`, `モック`,
  `バックエンド`, `パラメータ`, `スキーマ`, `ステータスバー`, `ラベル`,
  `バッジ`, `バージョン` — not paper-form single kanji (`欄`, `既定`, `窓`,
  `帯`, `札`, `版`, `印`) or folksy native paraphrases (`道具`, `順番待ち`,
  `偽の〜`, `つなぎ方`, `置き場`, `持ち主`, `確かめ`, `直し`, `手当て`).
  Keep natural fixed compounds where they actually fit (e.g., `空欄`, `窓口`).
- **No glosses on standard engineering terms**: never append explanations to
  terms every engineer knows (`バックエンド（モデルを実行する環境）`,
  `ジョブキュー（複数の依頼を積んでおく機能）`). Add a 5–10 character gloss
  only at first use of genuinely uncommon domain or project-specific jargon
  (`Goodhart 化（指標が目的化すること）`).
- **Keep ordinary Sino-Japanese verbs**: `確認する`, `使用する`, `修正する`,
  `連携する`, `検証する` (not `確かめる`, `直す`, `つなぎ方`).
- **No inflated nouns or metaphor verbs**: replace `正本`, `台帳`, `関門`,
  `契約` (unless it is the official term) with the concrete role (`基準ファイル`,
  `一覧`, `最終レビュー`, `ルール`), and replace body/person metaphors with
  the actual operation.
- **English in running Japanese prose**: turn ordinary English nouns/verbs into
  the established katakana or Japanese engineering term (`この task は` →
  `このタスクは`, `backend` → `バックエンド`), without leaving stray spaces
  around katakana (`mflux 以外の バックエンド の実装` → `mflux 以外のバックエンド実装`).
  Keep headings, table labels, and referenced keys as written. When a rendering
  still reads awkwardly, keep the original English word.

Illustrative pairs (pick what fits the sentence):

| Before | After |
|---|---|
| レシピ固有の欄はスキーマから生成する | レシピ固有のフィールドはスキーマから生成する |
| 既定のステップ数 / 組織の既定 | デフォルトのステップ数 / 組織デフォルト |
| 押した WezTerm の窓のクライアント | 押した WezTerm ウィンドウのクライアント |
| テストは偽の バックエンド を使って行う | テストではモックバックエンドを使う |
| ジョブの順番待ち（複数の依頼を積んでおく機能） | ジョブキュー |
| 起動時に存在を確かめ、前の版と比較する | 起動時に存在を確認し、前バージョンと比較する |
| アプリが 47800 番を握っていた | アプリが 47800 番ポートを使用していた |
| データが静かに壊れる | エラーを出さずにデータが不整合になる |

### Register and titles

- **Internal documents, specs, and design docs**: keep prose register
  consistent (`です・ます` or `である`, matching the repository); `体言止め` in
  bullets and tables pairs naturally with either. Replace spoken filler
  (`〜けど`, `〜なので`, `〜みたいな`, `〜とか`) with written forms (`〜が`,
  `〜ため`, `〜のような`, `〜など`), without climbing into officialese
  (`〜において`, `〜に関して`, `〜を実施する` → `〜で`, `〜について`, `〜する`).
- **PR and Issue titles**: state the one change or problem plainly. Details,
  conditions, and verification belong in the body, not in title parentheticals.

## Source check

Run after drafting or revising, before output or publication:

- **Claims against the change**: in a PR body, every stated change is in the
  diff, and a complete summary leaves nothing out. Describe the final state,
  not revision history.
- **Meaning after shortening**: compare against the source on negation,
  exceptions, conditions, certainty (`予定`, `〜と考えられる`, `〜の可能性がある`),
  numbers, units, scope (`すべて`, `一部`, `〜まで`), and who does what.
  Restore any lost nuance — shortening tends to raise certainty silently, so
  keep hedges unless the source is certain.

## Auditing

For a document or dialogue history:

1. Run the lint entry point on one Japanese Markdown file:
   ```
   ~/.claude/scripts/writing-metrics/lint.ts <file.md> [--json]
   ```
   Exit code is 0 regardless of finding count (1 only for input errors).
2. Judge each finding against the rules above; only ordinary prose nouns are
   real findings. Also check for Pass 1 residue, redundancy, and awkward native
   renderings (`欄`, `既定`, `窓`, `確かめ`), which the lint does not flag.
   Extend `Additional allowlist` in
   [references/protected-terms.md](references/protected-terms.md) when a false
   positive names a real entity.
3. For corpus-wide analysis across transcripts, use the scripts in the same
   directory: `fire-rate.ts`, `reask-rate.ts`, `baseline-mixing.ts`,
   `vocab-inventory.ts`, `task-src.ts`, `task-other.ts`.
4. Return a short list of rewrite candidates with one example sentence each.

## Guards

- **Cut wording, not substance**: when unsure whether the reader needs a
  technical rationale, condition, or caveat, keep the fact — never keep filler,
  duplication, or awkward wording out of caution.
- **Do not invent reasons**: put a technical reason in a comment or sentence
  only when verifiable from the code or source at hand; otherwise delete it.
- **Do not invent specifics**: when the source does not specify a file, value,
  or owner, keep the general wording or ask.
