#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null
/**
 * 対話履歴の和文応答に writing lint の検出器を当て、カテゴリ別の
 * 応答単位発火率と千字あたり件数を測る規範追跡ツール。
 * 比較対象は fire-rate-baseline.md に commit された過去の実測値。
 * transcript は保持期間（settings.json の `cleanupPeriodDays`）を過ぎると消えるため、
 * 二群比較モードは持たない — 保持期間より古い窓は再現できない。
 *
 * 使い方:
 *   fire-rate.ts [--from YYYY-MM-DD]
 *
 * `--from` は指定日の 00:00（+09:00 固定、ローカル TZ 非依存）以降を含む。
 */
import { readdir, readFile } from "node:fs/promises";
import {
  detectAll,
  type ItemLengths,
  itemLengths,
  loadDictionaries,
  proseStats,
  type ReplyKind,
  replyKind,
  resolveProtectedTermsPath,
  WORD_PAIRS,
  wordChoice,
} from "./detectors.ts";

function fail(msg: string): never {
  console.error(`fire-rate.ts: ${msg}`);
  process.exit(1);
}

let fromMs = -Infinity;
{
  const args = [...process.argv.slice(2)];
  const i = args.indexOf("--from");
  if (i >= 0) {
    const v = args[i + 1];
    if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(v)) {
      fail(`--from は YYYY-MM-DD 形式で指定する（got: ${v ?? "なし"}）`);
    }
    // Date.parse は "2026-13-45" のような不正値で NaN を返す。NaN との比較は
    // 常に false になり期間指定が黙って無効化されるため、ここで止める
    const ms = Date.parse(`${v}T00:00:00+09:00`);
    if (Number.isNaN(ms)) fail(`--from の日付が不正: ${v}`);
    fromMs = ms;
    args.splice(i, 2);
  }
  if (args.length > 0) {
    fail(
      `未知の引数: ${
        args.join(" ")
      }（usage: fire-rate.ts [--from YYYY-MM-DD]）`,
    );
  }
}

const dict = loadDictionaries(
  await readFile(await resolveProtectedTermsPath(), "utf8"),
);
const HOME = process.env.HOME!;

let n = 0;
let chars = 0;
const fired = new Map<string, number>();
const findings = new Map<string, number>();
let sentenceChars = 0;
let sentences = 0;
let itemLines = 0;
let labelFragmentLines = 0;
// 文体の差はスキル文脈に集中していた（plan 790 字 vs 文脈なし 191 字）ので、
// 全体平均だけでは施策の効果が見えない。/plan や /impl が現れた時点から次の
// マーカーまでを同じ文脈として数える: スキル実行中の質問応答も同じ文脈に属する
type Context = "plan" | "impl" | "do" | "none";
const byContext: Record<Context, number[]> = {
  plan: [],
  impl: [],
  do: [],
  none: [],
};
const coinedCounts = new Map<string, number>();
const establishedCounts = new Map<string, number>();
// 箇条書きの長さは文脈（スキル実行中か）と返答種別（質問 / 報告 / Plan ready）の
// 両方で偏るので、別軸で溜める
type Lengths = ItemLengths;
const emptyLengths = (): Lengths => ({ lines: [], linesProse: [], blocks: [] });
const itemsAll = emptyLengths();
const itemsByContext: Record<Context, Lengths> = {
  plan: emptyLengths(),
  impl: emptyLengths(),
  do: emptyLengths(),
  none: emptyLengths(),
};
const itemsByKind: Record<ReplyKind, Lengths> = {
  question: emptyLengths(),
  report: emptyLengths(),
  "plan-ready": emptyLengths(),
  other: emptyLengths(),
};
function addLengths(into: Lengths, from: Lengths) {
  into.lines.push(...from.lines);
  into.linesProse.push(...from.linesProse);
  into.blocks.push(...from.blocks);
}

function userText(r: Record<string, unknown>): string | null {
  const m = r.message as { role?: string; content?: unknown } | undefined;
  if (r.type !== "user" || !m) return null;
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    const texts: string[] = [];
    for (const b of m.content) {
      if (
        b && typeof b === "object" && (b as { type?: unknown }).type === "text"
      ) {
        const text = (b as { text?: unknown }).text;
        if (typeof text === "string") texts.push(text);
      }
    }
    return texts.length ? texts.join("\n") : null;
  }
  return null;
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

async function* files(dir: string): AsyncGenerator<string> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory()) yield* files(p);
    else if (e.name.endsWith(".jsonl")) yield p;
  }
}

for await (const path of files(`${HOME}/.claude/projects`)) {
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch {
    continue;
  }
  let context: Context = "none";
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    let r: Record<string, unknown>;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (r.isSidechain) continue;
    // isMeta のユーザー行は skill 本文の展開で、/plan や /impl の文字列を含むが
    // ユーザーの発話ではない。assistant 行の母集団は 08-30 の baseline と揃えて
    // isMeta を見ない
    if (r.type === "user" && r.isMeta) continue;
    const u = userText(r);
    if (u !== null) {
      if (/(^|\s|>)\/plan(\s|$|<)/.test(u)) context = "plan";
      else if (/(^|\s|>)\/impl(\s|$|<)/.test(u)) context = "impl";
      else if (/(^|\s|>)\/do(\s|$|<)/.test(u)) context = "do";
      continue;
    }
    if (r.type !== "assistant") continue;
    const blocks = (r.message as {
      content?: Array<
        {
          type: string;
          text?: string;
          name?: string;
          input?: { skill?: string };
        }
      >;
    })?.content;
    if (!Array.isArray(blocks)) continue;
    // /do は普通の依頼からも始まり、そのときユーザーの発話に /do は現れない
    if (blocks.some((b) => b.name === "Skill" && b.input?.skill === "do")) {
      context = "do";
    }
    const text = blocks.filter((b) => b.type === "text" && b.text).map((b) =>
      b.text!
    ).join("\n").trim();
    if (text.length < 20) continue;
    // 検出器の契約は和文 Markdown。英語応答を混ぜると telegraphic が総発火する
    const ja = (text.match(/[぀-ヿ一-鿿]/g) ?? []).length;
    if (ja / text.length < 0.1) continue;
    const ts = Date.parse(String(r.timestamp ?? ""));
    if (Number.isNaN(ts) || ts < fromMs) continue;
    n++;
    chars += text.length;
    byContext[context].push(text.length);
    const st = proseStats(text);
    sentences += st.sentences;
    sentenceChars += st.sentenceChars;
    itemLines += st.itemLines;
    labelFragmentLines += st.labelFragmentLines;
    const il = itemLengths(text);
    addLengths(itemsAll, il);
    addLengths(itemsByContext[context], il);
    addLengths(itemsByKind[replyKind(text)], il);
    const cats = new Set<string>();
    for (const f of detectAll(text, dict)) {
      cats.add(f.category);
      findings.set(f.category, (findings.get(f.category) ?? 0) + 1);
    }
    for (const c of cats) fired.set(c, (fired.get(c) ?? 0) + 1);
    for (const w of wordChoice(text)) {
      coinedCounts.set(
        w.coined,
        (coinedCounts.get(w.coined) ?? 0) + w.coinedCount,
      );
      establishedCounts.set(
        w.established,
        (establishedCounts.get(w.established) ?? 0) + w.establishedCount,
      );
    }
  }
}

if (n === 0) {
  console.log("対象応答 0 件（指定期間に和文のメイン対話応答がない）");
  process.exit(0);
}

const CATS = [
  "workflow_vocab",
  "mixed_latin_word",
  "arrow_chain",
  "telegraphic_fragment",
  "paren_chain",
];
console.log(`対象: n=${n} 応答, ${chars.toLocaleString()} 字`);
console.log("\ncategory              発火率   件数/千字");
for (const c of CATS) {
  const rate = ((fired.get(c) ?? 0) / n * 100).toFixed(1);
  const dens = ((findings.get(c) ?? 0) / chars * 1000).toFixed(2);
  console.log(`${c.padEnd(22)} ${rate.padStart(5)}%   ${dens.padStart(8)}`);
}
console.log(
  `\n文平均長 ${
    (sentences ? sentenceChars / sentences : 0).toFixed(1)
  } 字（${sentences.toLocaleString()} 文）、ラベル断片 ${
    itemLines ? (labelFragmentLines / itemLines * 100).toFixed(1) : "0.0"
  }%（${labelFragmentLines.toLocaleString()}/${itemLines.toLocaleString()} 行）`,
);
console.log("\n語の選び方（1 万字あたり）");
for (const p of WORD_PAIRS) {
  const per10k = (k: number) => (k / chars * 10000).toFixed(2);
  console.log(
    `${p.coined} ${
      per10k(coinedCounts.get(p.coined) ?? 0)
    } / ${p.established} ${per10k(establishedCounts.get(p.established) ?? 0)}`,
  );
}
console.log("\nスキル文脈別 文字数（応答数 / 中央値）");
for (const [ctx, xs] of Object.entries(byContext)) {
  console.log(
    `${ctx.padEnd(6)} ${String(xs.length).padStart(6)} / ${
      median(xs).toFixed(0).padStart(6)
    }`,
  );
}

function quantile(xs: number[], p: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor((s.length - 1) * p)];
}
function over(xs: number[], k: number): string {
  return xs.length
    ? (xs.filter((x) => x > k).length / xs.length * 100).toFixed(1)
    : "0.0";
}
function lengthsRow(label: string, l: Lengths): string {
  return `${label.padEnd(16)} ${String(l.lines.length).padStart(6)} / ${
    String(quantile(l.lines, 0.5)).padStart(4)
  } / ${String(quantile(l.lines, 0.9)).padStart(4)} / ${
    over(l.lines, 100).padStart(5)
  }% / ${over(l.linesProse, 100).padStart(5)}% / ${
    String(quantile(l.blocks, 0.5)).padStart(4)
  } / ${String(quantile(l.blocks, 0.9)).padStart(4)}`;
}
console.log(
  "\n箇条書き（行数 / 行 p50 / 行 p90 / 100 字超 raw / 100 字超 prose / 項目 p50 / 項目 p90）",
);
console.log(lengthsRow("all", itemsAll));
for (const [ctx, l] of Object.entries(itemsByContext)) {
  console.log(lengthsRow(`ctx:${ctx}`, l));
}
for (const [kind, l] of Object.entries(itemsByKind)) {
  console.log(lengthsRow(`kind:${kind}`, l));
}
