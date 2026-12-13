import { test } from "bun:test";
import { assert, assertEquals, assertThrows } from "@std/assert";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  analyzeLines,
  detectAll,
  detectArrowChain,
  detectMixedLatinWord,
  detectParenChain,
  detectTelegraphicFragment,
  detectWorkflowVocab,
  type Dictionaries,
  itemLengths,
  loadDictionaries,
  proseStats,
  replyKind,
  resolveProtectedTermsPath,
  wordChoice,
} from "./detectors.ts";

const realDict = loadDictionaries(
  await readFile(await resolveProtectedTermsPath(), "utf8"),
);

function lines(text: string) {
  return analyzeLines(text);
}

// --- 辞書ローダ -------------------------------------------------------------

test("loadDictionaries: 実ファイルからワークフロー語彙11語が得られる", () => {
  assertEquals(realDict.workflow.length, 11);
  assert(realDict.workflow.includes("step"));
  assert(realDict.workflow.includes("phase"));
  assert(realDict.workflow.includes("self-audit"));
});

test("loadDictionaries: 表の右セルの訳語が混入しない", () => {
  for (const w of realDict.workflow) {
    assert(/^[a-z-]+$/.test(w), `non-ascii workflow word leaked: ${w}`);
  }
});

test("loadDictionaries: 許可語が20語以上あり、散文が混入しない", () => {
  assert(realDict.allow.size >= 20);
  assert(realDict.allow.has("diff"));
  assert(realDict.allow.has("nix"));
  assert(realDict.allow.has("api"));
  // Domain terms 節の導入文 "Keep these as-is; ..." が語として混入していない
  assert(!realDict.allow.has("keep"));
  assert(!realDict.allow.has("these"));
});

test("loadDictionaries: allowlist フェンス欠落は例外", () => {
  assertThrows(
    () =>
      loadDictionaries(
        "## Domain terms x\n\ndiff, commit\n\n- Established acronyms: API\n\n## Words that are findings\n\n| Word | x |\n|---|---|\n| task | タスク |\n",
      ),
    Error,
    "allowlist",
  );
});

test("loadDictionaries: 語数不足は例外（節はあるが中身が薄い）", () => {
  const md = [
    "## Domain terms x",
    "",
    "diff, commit",
    "",
    "- Established acronyms: API",
    "",
    "## Words that are findings",
    "",
    "| Word | x |",
    "|---|---|",
    "| task | タスク / 作業 |",
    "",
    "## Additional allowlist",
    "",
    "```allowlist",
    "nix",
    "```",
  ].join("\n");
  assertThrows(() => loadDictionaries(md), Error, "too small");
});

// --- analyzeLines -----------------------------------------------------------

test("analyzeLines: コードフェンスで行番号が保存される", () => {
  const ls = lines("a\n```\ncode1\ncode2\n```\nb");
  assertEquals(ls.length, 6);
  assertEquals(ls[5].no, 6);
  assertEquals(ls[5].kind, "prose");
  assertEquals(ls[1].kind, "fence");
  assertEquals(ls[3].kind, "fence");
});

test("analyzeLines: 見出し・表・太字ラベル・URL単独行を分類する", () => {
  const ls = lines(
    "## 見出し\n| a | b |\n- **設計判断**: 中身\nhttps://example.com/x\n地の文です",
  );
  assertEquals(ls.map((l) => l.kind), [
    "heading",
    "table",
    "boldLabel",
    "urlOnly",
    "prose",
  ]);
});

// --- workflow_vocab ---------------------------------------------------------

test("workflow_vocab: 地の文の語を検出し、複数形・大文字も同一視する", () => {
  const f1 = detectWorkflowVocab(lines("この task を進める。"), realDict);
  assertEquals(f1.length, 1);
  assertEquals(f1[0].matched, "task");
  const f2 = detectWorkflowVocab(lines("複数の tasks を管理する。"), realDict);
  assertEquals(f2.length, 1);
  assertEquals(f2[0].matched, "tasks");
  const f3 = detectWorkflowVocab(lines("この Task を確認する。"), realDict);
  assertEquals(f3.length, 1);
});

test("workflow_vocab: ID 参照・鉤括弧引用・見出し・インラインコードは免除", () => {
  const cases = [
    "Task 3 を実装した。",
    "「この task は複雑だ」という例を示す。",
    "## task の一覧",
    "この `task` はコード参照だ。",
    "the task is done",
  ];
  for (const c of cases) {
    assertEquals(
      detectWorkflowVocab(lines(c), realDict).length,
      0,
      `should not fire: ${c}`,
    );
  }
});

test("workflow_vocab: 複合語の内側では発火しない", () => {
  assertEquals(
    detectWorkflowVocab(lines("task-planning の話をする。"), realDict).length,
    0,
  );
});

test("workflow_vocab: 大文字複合名・スラッシュ複合・角括弧タグは免除", () => {
  const cases = [
    "plan の Task Outline が分解の正本になる。", // 大文字始まりの複合名
    "表の11語（step/phase 分割）に限定する。", // スラッシュ複合
    "- [orchestrator-only] 検証コマンドが通ること。", // 角括弧タグ
    "- task: 対象を列挙する", // フィールドラベル
  ];
  for (const c of cases) {
    assertEquals(
      detectWorkflowVocab(lines(c), realDict).length,
      0,
      `should not fire: ${c}`,
    );
  }
});

// --- mixed_latin_word -------------------------------------------------------

test("mixed_latin_word: 許可外の一般語を検出する", () => {
  const f = detectMixedLatinWord(lines("この build は再現できる。"), realDict);
  assertEquals(f.length, 1);
  assertEquals(f[0].matched, "build");
});

test("mixed_latin_word: 許可語・略語・識別子・workflow語・ID参照は免除", () => {
  const cases = [
    "deno で実装する。", // allowlist
    "複数の fixtures を使う。", // allowlist の複数形
    "API を呼び出す。", // acronym
    "foo.ts を編集する。", // identifier
    "proseOnly を移植する。", // camelCase
    "TaskCreate ツールを使う。", // PascalCase
    "この task を進める。", // workflow 側で報告
    "Round 1 の指摘を反映した。", // ID 参照
    "Auditing 節を書き換える。", // 大文字始まりの名前参照
    "Domain terms 行を確認する。", // 複合名の後半トークン
    "ja-prose-clarity 規則に従う。", // ハイフン2連結以上は kebab-case 名
    "- [file-state] settings.json に許可がある。", // 角括弧タグ
    "- observation: 対象は2ファイルのみ / source: 実測", // フィールドラベル
  ];
  for (const c of cases) {
    assertEquals(
      detectMixedLatinWord(lines(c), realDict).length,
      0,
      `should not fire: ${c}`,
    );
  }
});

test("mixed_latin_word: 同一行の同一語は1件に集約する", () => {
  const f = detectMixedLatinWord(
    lines("この build と build を比べる。"),
    realDict,
  );
  assertEquals(f.length, 1);
});

// --- arrow_chain ------------------------------------------------------------

test("arrow_chain: 1文中の矢印2回以上で検出、1回は許容", () => {
  assertEquals(
    detectArrowChain(lines("入力 → 検証 → 保存の順で進む。")).length,
    1,
  );
  assertEquals(
    detectArrowChain(lines("A -> B -> C の流れになる。")).length,
    1,
  );
  assertEquals(detectArrowChain(lines("入力 → 検証だけ行う。")).length, 0);
  assertEquals(detectArrowChain(lines("a -> b -> c")).length, 0); // 和文でない
});

// --- telegraphic_fragment ---------------------------------------------------

test("telegraphic_fragment: ひらがなゼロの電報体を検出する", () => {
  assertEquals(detectTelegraphicFragment(lines("idx stable exit 0")).length, 1);
  assertEquals(
    detectTelegraphicFragment(lines("設定変更完了 (再起動不要)")).length,
    1,
  );
});

test("telegraphic_fragment: 免除規則", () => {
  const cases = [
    "設定を変更した (再起動は不要)", // ひらがなを含む
    "リファクタリング", // 単語1つだけ
    "## 環境構築手順", // 見出し
    "https://example.com/path", // URL 単独
    "- **設計判断**: 辞書構成", // 太字ラベル
    "- SOURCE `x.ts:1-2` — proseOnly の構造を移植する", // ラベル—説明形（説明部にひらがな）
    "完了。", // 6字未満
    "cask(11) / plist(10) / tar(12) / gitignore(12)", // スラッシュ区切りのデータ列挙
    "- The regression script reports zero regressions across both files.", // 英文（機械契約行）
    "All tests pass and the gate returns green results now.", // 英文（語数6以上）
  ];
  for (const c of cases) {
    assertEquals(
      detectTelegraphicFragment(lines(c)).length,
      0,
      `should not fire: ${c}`,
    );
  }
});

// --- paren_chain ------------------------------------------------------------

test("paren_chain: 1文中の括弧2グループで検出、入れ子は1つと数える", () => {
  assertEquals(
    detectParenChain(lines("この機能（試験）は環境（macOS）で動く。")).length,
    1,
  );
  assertEquals(
    detectParenChain(lines("外側（内側（さらに内側））の構造だ。")).length,
    0,
  );
  assertEquals(detectParenChain(lines("補足（詳細は後述）を書く。")).length, 0);
  assertEquals(
    detectParenChain(
      lines("ファイル(277) / テスト(222) / コミット(187) / エラー(80)"),
    )
      .length,
    0, // データ列挙行
  );
});

// --- fixture 回帰 -----------------------------------------------------------

const bad = await readFile(
  join(import.meta.dirname, "fixtures/bad.md"),
  "utf8",
);
const good = await readFile(
  join(import.meta.dirname, "fixtures/good.md"),
  "utf8",
);

function countBy(text: string, dict: Dictionaries): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const f of detectAll(text, dict)) {
    counts[f.category] = (counts[f.category] ?? 0) + 1;
  }
  return counts;
}

test("fixture: bad.md のカテゴリ別期待件数", () => {
  assertEquals(countBy(bad, realDict), {
    workflow_vocab: 6,
    mixed_latin_word: 1,
    arrow_chain: 1,
    telegraphic_fragment: 2,
    paren_chain: 1,
  });
});

test("fixture: bad.md の行番号がフェンスを跨いで正しい", () => {
  const fs = detectAll(bad, realDict);
  assertEquals(
    fs.filter((f) => f.category === "workflow_vocab").map((f) => f.line),
    [7, 7, 13, 13, 21, 21],
  );
  assertEquals(
    fs.filter((f) => f.category === "telegraphic_fragment").map((f) => f.line),
    [17, 19],
  );
});

test("fixture: good.md は全カテゴリ0件（誤検出4形を含む）", () => {
  assertEquals(countBy(good, realDict), {});
});

// --- 集計指標 ---------------------------------------------------------------

test("proseStats: 文平均長は fence と表を除いた地の文の 。区切りで数える", () => {
  const text = [
    "短い文です。もう少し長い文をここに置きます。",
    "```",
    "code line that is not a sentence at all。",
    "```",
    "| 表 | 行 |",
    "|---|---|",
    "| これは表なので数えない。 | x |",
  ].join("\n");
  const s = proseStats(text);
  assertEquals(s.sentences, 2);
  // 「短い文です。」6 字 + 「もう少し長い文をここに置きます。」16 字 = 22 / 2
  assertEquals(s.meanSentenceLength, 11);
});

test("proseStats: 句点で終わらない箇条書きとラベル行を断片として数える", () => {
  const text = [
    "- **設定**: `enabled = true` で有効",
    "- 完全な文で書かれた項目です。",
    "- `magick` で変換する",
    "**端末層**: headless では false",
    "1. 番号付きも文なら断片ではない。",
  ].join("\n");
  const s = proseStats(text);
  assertEquals(s.itemLines, 5);
  assertEquals(s.labelFragmentLines, 3);
  assertEquals(s.labelFragmentRatio, 0.6);
});

// --- 箇条書きの長さ ---------------------------------------------------------

test("itemLengths: bullet 行の字数は marker と ** を除き、番号付き行とラベル行と fence は数えない", () => {
  const text = [
    "- **対象**: `config.ts` を直す",
    "  - 入れ子も 1 行",
    "1. 番号付きは骨組みなので数えない",
    "**端末層**: marker なしのラベル行も数えない",
    "```",
    "- fence の中は数えない",
    "```",
    "| 表 | - 表も数えない |",
  ].join("\n");
  const r = itemLengths(text);
  assertEquals(r.lines, [
    "対象: `config.ts` を直す".length,
    "入れ子も 1 行".length,
  ]);
  // prose は code span を ␣ 1 文字に置換した長さ
  assertEquals(r.linesProse, ["対象: ␣ を直す".length, "入れ子も 1 行".length]);
});

test("itemLengths: tight な入れ子では親の項目が子を含み、子も自分の項目を持つ", () => {
  const text = [
    "- 親の事実です",
    "  - 子の補足です",
    "    続きの散文",
    "- 次の親",
  ].join("\n");
  const r = itemLengths(text);
  const parent = "親の事実です".length + "子の補足です".length +
    "続きの散文".length;
  const child = "子の補足です".length + "続きの散文".length;
  assertEquals(r.blocks, [parent, child, "次の親".length]);
  for (const [i, b] of r.blocks.entries()) assert(b >= r.lines[i]);
});

test("itemLengths: loose list でも空行 1 行を跨いで子が親の項目に入り、連続 2 空行で閉じる", () => {
  const text = [
    "- 親",
    "",
    "  - 子",
    "",
    "",
    "  - 別の段落の bullet",
  ].join("\n");
  const r = itemLengths(text);
  assertEquals(r.blocks[0], "親".length + "子".length);
  assertEquals(r.blocks[2], "別の段落の bullet".length);
});

test("itemLengths: 番号付き骨組みの配下の bullet は opener になり、骨組み自体は数えない", () => {
  const text = [
    "3. What the reader must decide",
    "   - 対象",
    "     - 放置した場合の影響",
    "4. 次の節",
  ].join("\n");
  const r = itemLengths(text);
  assertEquals(r.lines, ["対象".length, "放置した場合の影響".length]);
  assertEquals(r.blocks, [
    "対象".length + "放置した場合の影響".length,
    "放置した場合の影響".length,
  ]);
});

test("replyKind: 質問・報告・Plan ready・その他を見出しと固定文字列で分ける", () => {
  assertEquals(
    replyKind("### どちらにしますか？\n\n- **A.** x\n\n> 推奨: A。"),
    "question",
  );
  assertEquals(
    replyKind("Gate は PASS。\n\nFull record: ~/x.md"),
    "report",
  );
  assertEquals(
    replyKind(
      "計画どおり、gate を通過\n\n**どこまで確かめたか**\n- テスト 12 件",
    ),
    "other",
  );
  assertEquals(
    replyKind(
      "依頼どおり。\n\n**確認したこと**\n- テスト 12 件\n\n**あなたに決めてほしいこと**（1 つ）\n\n### 残しますか？\n\n> 推奨: A。",
    ),
    "report",
  );
  // 2026-11-19 より前の見出しも報告として数える
  assertEquals(
    replyKind("依頼どおり。\n\n**確かめたこと**\n- テスト 12 件"),
    "report",
  );
  assertEquals(
    replyKind("## Plan ready\n- Status: PENDING APPROVAL"),
    "plan-ready",
  );
  assertEquals(replyKind("ふつうの返答です。"), "other");
  // ^### が行頭一致になるのは m フラグがあるときだけ
  assertEquals(replyKind("前置き\n### 進めますか？\n> 推奨: B。"), "question");
});

// --- 語の選び方 --------------------------------------------------------------

test("wordChoice: 不自然な言い換えと定着した語を対で数える", () => {
  const text = [
    "前の版では落ちていました。新しいバージョンで直っています。",
    "初版と日本語版、最新版と更新版は数えません。",
    "**確認したこと**",
    "`確かめる` はコードなので数えません。動かして確かめ、ログも確認しました。",
    "レシピ固有の欄はフィールドに直し、空欄と備考欄は残します。",
    "既定値ではなくデフォルトを使います。既定の動作も変えます。",
    "WezTerm の窓はウィンドウに直し、窓口と同窓は数えません。",
    "この道具はツールと呼びます。",
    "```",
    "確認 確認 欄 既定 窓 道具",
    "```",
  ].join("\n");
  assertEquals(wordChoice(text), [
    {
      coined: "版",
      established: "バージョン",
      coinedCount: 1,
      establishedCount: 1,
    },
    {
      coined: "確かめ",
      established: "確認",
      coinedCount: 1,
      establishedCount: 1,
    },
    {
      coined: "欄",
      established: "フィールド",
      coinedCount: 1,
      establishedCount: 1,
    },
    {
      coined: "既定",
      established: "デフォルト",
      coinedCount: 2,
      establishedCount: 1,
    },
    {
      coined: "窓",
      established: "ウィンドウ",
      coinedCount: 1,
      establishedCount: 1,
    },
    {
      coined: "道具",
      established: "ツール",
      coinedCount: 1,
      establishedCount: 1,
    },
  ]);
});
