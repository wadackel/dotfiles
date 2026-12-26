#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null
// Writes the /autopilot ledger for the controller, so that its bookkeeping costs one short call
// and never passes through its context.
// Usage:
//   ledger.ts report        --ledger <path> --unit <#> --file <report file> [--base <ref>]
//   ledger.ts advisor-brief --ledger <path> --unit <#> [--report <report file>] --out <path>
//   ledger.ts pre-clear     --ledger <path> --unit <#> --worktree <path> --tree <sha> [--base <ref>]
//   ledger.ts set           --ledger <path> --unit <#> <Column>=<value>...
//   ledger.ts add           --ledger <path> --section <heading> <line>...
// `report` records a unit's report in its row and in the Review hunks, Decisions and Parked
// sections, and prints a short summary; a report with gaps writes nothing and lists them.
// Exit 0 written, 1 gaps in the report, 2 bad input.

import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { run } from "../../../../agents/lib/proc.ts";
import {
  changeHash,
  findUnitsRow,
  updateRow,
  withLedgerLock,
} from "./merge-pr.ts";

const LABELS = [
  "STATUS",
  "Do file",
  "Branch",
  "Worktree",
  "PR",
  "ALL_PASS head",
  "Review",
  "Review head",
  "Review hunks",
  "Decisions",
  "Parked",
  "Blocked",
  "Unverified",
] as const;
type Label = (typeof LABELS)[number];
export type Report = Partial<Record<Label, string[]>>;

// Longest label first, so `Review head:` is not read as `Review:`.
const LABEL_LINE = new RegExp(
  `^(${
    [...LABELS].sort((a, b) => b.length - a.length).map((l) =>
      l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    ).join("|")
  }):\\s*(.*)$`,
);

export function parseReport(text: string): Report {
  const out: Report = {};
  let current: Label | null = null;
  for (const raw of text.replace(/^```\w*\n|\n```\s*$/g, "").split("\n")) {
    const m = raw.trim().match(LABEL_LINE);
    if (m) {
      current = m[1] as Label;
      out[current] = m[2] ? [m[2].trim()] : [];
    } else if (current && raw.trim()) {
      out[current]!.push(raw.trim().replace(/^[-*]\s+/, ""));
    }
  }
  return out;
}

const one = (r: Report, l: Label) => (r[l] ?? []).join(" ").trim();
const items = (r: Report, l: Label) =>
  (r[l] ?? []).filter((s) => s && !/^none\.?$/i.test(s));
const FULL_SHA = /^[0-9a-f]{40}$/;

export function gapsOf(r: Report): string[] {
  const gaps = LABELS.filter((l) => !(l in r)).map((l) => `no \`${l}:\` line`);
  const status = one(r, "STATUS");
  if (!/^(DONE|DONE_WITH_CONCERNS|PARKED|BLOCKED)$/.test(status)) {
    gaps.push(
      `STATUS \`${status}\` is not DONE, DONE_WITH_CONCERNS, PARKED or BLOCKED`,
    );
  }
  if (!status.startsWith("DONE")) return gaps;
  if (!/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+|#\d+/.test(one(r, "PR"))) {
    gaps.push("DONE without a PR");
  }
  const allPass = one(r, "ALL_PASS head").split(/\s/)[0] ?? "";
  if (
    !FULL_SHA.test(allPass) && !/^none \(.+\)/.test(one(r, "ALL_PASS head"))
  ) {
    gaps.push("the ALL_PASS head is neither a full sha nor `none (<why>)`");
  }
  if (!/^PASS\b/.test(one(r, "Review"))) {
    gaps.push("DONE without `Review: PASS`");
  }
  const head = one(r, "Review head").split(/\s/)[0] ?? "";
  if (!FULL_SHA.test(head)) gaps.push("the Review head is not a full sha");
  else if (FULL_SHA.test(allPass) && allPass !== head) {
    gaps.push(
      `the Review head ${head.slice(0, 7)} is not the ALL_PASS head ${
        allPass.slice(0, 7)
      }`,
    );
  }
  return gaps;
}

// Appends lines to a `## <heading>` section, replacing a lone `none`, skipping lines it holds.
export function addToSection(
  text: string,
  heading: string,
  lines: string[],
): string {
  const all = text.split("\n");
  const title = new RegExp(
    `^##\\s+${heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`,
  );
  let at = all.findIndex((l) => title.test(l));
  if (at < 0) {
    while (all.length && !all.at(-1)!.trim()) all.pop();
    all.push("", `## ${heading}`, "");
    at = all.length - 2;
  }
  let end = all.findIndex((l, i) => i > at && /^##\s/.test(l));
  if (end < 0) end = all.length;
  let core = all.slice(at + 1, end);
  while (core.length && !core[0]!.trim()) core.shift();
  while (core.length && !core.at(-1)!.trim()) core.pop();
  if (
    core.length === 1 &&
    /^(-\s+|\d+\.\s+)?(none|なし)\.?$/i.test(core[0]!.trim())
  ) core = [];
  const fresh = lines.filter((l) => !core.some((h) => h.trim() === l.trim()));
  if (!fresh.length) return text;
  all.splice(at + 1, end - (at + 1), "", ...core, ...fresh, "");
  return all.join("\n");
}

const numberedCount = (text: string, heading: string) => {
  const all = text.split("\n");
  const at = all.findIndex((l) => new RegExp(`^##\\s+${heading}\\s*$`).test(l));
  if (at < 0) return 0;
  let n = 0;
  for (let i = at + 1; i < all.length && !/^##\s/.test(all[i]!); i++) {
    if (/^\d+\.\s/.test(all[i]!)) n++;
  }
  return n;
};

const HOLD = "取り消せない操作";
const HOLD_FOREIGN = ["権限・信頼境界", "秘密情報・認証"];

const PRE_CLEAR = /^PRE_CLEAR \(([0-9a-f]{16})\)$/;

// Resolves the base commit for a unit's diff so a clean rebase onto a newer base
// produces the same changeHash: prefers `merge-base(ref, baseRef)` when baseRef resolves,
// falling back to the ledger row's Start sha.
export async function resolveDiffBase(
  worktree: string,
  ref: string,
  startSha: string,
  base?: string,
): Promise<string> {
  const candidates: string[] = [];
  if (base) {
    candidates.push(base, `origin/${base}`);
  } else {
    const sym = await run("git", [
      "-C",
      worktree,
      "symbolic-ref",
      "--quiet",
      "refs/remotes/origin/HEAD",
    ]);
    if (sym.code === 0 && sym.stdout.trim()) {
      candidates.push(sym.stdout.trim());
    }
    candidates.push("origin/main", "origin/master");
  }
  for (const c of candidates) {
    const mb = await run("git", ["-C", worktree, "merge-base", ref, c]);
    if (mb.code === 0 && FULL_SHA.test(mb.stdout.trim())) {
      return mb.stdout.trim();
    }
  }
  if (/^[0-9a-f]{7,40}$/.test(startSha)) return startSha;
  throw new Error(`cannot resolve diff base in ${worktree}`);
}

export function recordReport(
  text: string,
  unit: string,
  r: Report,
  opts?: { currentHash?: string | null },
): { text: string; summary: string[] } {
  const row = findUnitsRow(text, unit);
  const has = (c: string) => row.header.includes(c.toLowerCase());
  const status = one(r, "STATUS");
  const pr = one(r, "PR");
  const review = one(r, "Review");
  const head = one(r, "Review head").split(/\s/)[0] ?? "";
  const set: Record<string, string> = {};
  if (has("Branch") && one(r, "Branch")) set.Branch = one(r, "Branch");
  if (has("PR") && !/^none\b/i.test(pr)) set.PR = pr;
  if (has("ALL_PASS head") && status.startsWith("DONE")) {
    set["ALL_PASS head"] = one(r, "ALL_PASS head");
  }
  if (has("Review")) {
    set.Review = /^PASS\b/.test(review) ? `PASS at ${head}` : review;
  }
  const existingCheck = row.header.includes("check")
    ? (row.cells[row.header.indexOf("check")] ?? "").replace(/`/g, "").trim()
    : "";
  const pre = existingCheck.match(PRE_CLEAR);
  let checkNote = existingCheck || (has("Check") ? "none" : "no column");
  if (pre) {
    if (status === "DONE" && opts?.currentHash && opts.currentHash === pre[1]) {
      set.Check = "CLEAR (check 1)";
      checkNote = "CLEAR (check 1) (promoted from PRE_CLEAR; diff unchanged)";
    } else {
      const why = status !== "DONE"
        ? `STATUS is ${status}`
        : opts?.currentHash
        ? "diff changed since pre-review"
        : "could not verify diff hash";
      checkNote = `needs closing check (${why})`;
    }
  }
  let out = updateRow(row, { set });
  const prRef = pr.match(/\/pull\/(\d+)/)?.[1]
    ? `#${pr.match(/\/pull\/(\d+)/)![1]}`
    : pr;
  const hunks = items(r, "Review hunks");
  out = addToSection(
    out,
    "Review hunks",
    hunks.map((h) => `- ${unit} ${prRef}: ${h}`),
  );
  out = addToSection(
    out,
    "Decisions",
    items(r, "Decisions").map((d) => `- ${unit}: ${d}`),
  );
  const parked = items(r, "Parked");
  const newParked = parked.filter((p) =>
    !out.includes(`. ${p} (unit ${unit})`)
  );
  if (newParked.length) {
    const n = numberedCount(out, "Parked");
    out = addToSection(
      out,
      "Parked",
      newParked.map((p, i) => `${n + i + 1}. ${p} (unit ${unit})`),
    );
  }
  const summary = [
    `unit ${unit}: ${status}, PR ${pr || "none"}, Review ${
      set.Review ?? review
    }`,
    `Worktree: ${one(r, "Worktree") || "none"}`,
    `Check so far: ${checkNote}`,
    ...hunks.filter((h) => h.includes(HOLD)).map((h) =>
      `Holds the merge: ${h}`
    ),
    ...hunks.filter((h) =>
      !h.includes(HOLD) && HOLD_FOREIGN.some((l) => h.includes(l))
    ).map((h) =>
      `Holds the merge only on a branch the agent did not create: ${h}`
    ),
    ...parked.map((p) => `Parked: ${p}`),
    ...(status === "BLOCKED" ? [`Blocked: ${one(r, "Blocked")}`] : []),
  ];
  return { text: out, summary };
}

function extractSection(text: string, heading: string): string {
  const all = text.split("\n");
  const title = new RegExp(
    `^##\\s+${heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`,
  );
  const at = all.findIndex((l) => title.test(l));
  if (at < 0) return "";
  let end = all.findIndex((l, i) => i > at && /^##\s/.test(l));
  if (end < 0) end = all.length;
  return all.slice(at, end).join("\n").trim();
}

// Bundles only the contract, run rules, target unit row, do file, and report so a stateless
// advisor does not spend multiple Bash turns reading a 50+ KB growing ledger.
export function buildAdvisorBrief(
  ledgerText: string,
  unit: string,
  extra?: { doPath?: string; doContent?: string; reportPath?: string; reportContent?: string },
): string {
  const lines = ledgerText.split("\n");
  const firstH2 = lines.findIndex((l) => /^##\s/.test(l));
  const header = (firstH2 >= 0 ? lines.slice(0, firstH2) : lines)
    .join("\n")
    .trim();
  const contract = extractSection(ledgerText, "Contract");
  const runRules = extractSection(ledgerText, "Run rules");
  const row = findUnitsRow(ledgerText, unit);
  const headerIdx = row.lines.findIndex((l, i) =>
    i < row.index && l.trim().startsWith("|") &&
    row.lines[i + 1]?.trim().startsWith("|")
  );
  const unitTable = headerIdx >= 0
    ? [row.lines[headerIdx]!, row.lines[headerIdx + 1]!, row.lines[row.index]!]
      .join("\n")
    : row.lines[row.index]!;
  const parts = [
    header,
    contract,
    runRules,
    `## Unit ${unit} row\n\n${unitTable}`,
  ].filter(Boolean);
  if (extra?.doContent !== undefined) {
    parts.push(`## Do file (${extra.doPath ?? ""})\n\n${extra.doContent.trim()}`);
  }
  if (extra?.reportContent !== undefined) {
    parts.push(
      `## Report (${extra.reportPath ?? ""})\n\n${extra.reportContent.trim()}`,
    );
  }
  return `${parts.join("\n\n")}\n`;
}

async function writeLedger(path: string, text: string) {
  // A new name each time, created exclusively: a fixed one could already be a link elsewhere.
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(tmp, text, { flag: "wx" });
  await rename(tmp, path);
}

const USAGE = `usage:
  ledger.ts report        --ledger <path> --unit <#> --file <report file> [--base <ref>]
  ledger.ts advisor-brief --ledger <path> --unit <#> [--report <report file>] --out <path>
  ledger.ts pre-clear     --ledger <path> --unit <#> --worktree <path> --tree <sha> [--base <ref>]
  ledger.ts set           --ledger <path> --unit <#> <Column>=<value>...
  ledger.ts add           --ledger <path> --section <heading> <line>...`;

async function main() {
  const [verb, ...rest] = process.argv.slice(2);
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      ledger: { type: "string" },
      unit: { type: "string" },
      file: { type: "string" },
      report: { type: "string" },
      out: { type: "string" },
      section: { type: "string" },
      worktree: { type: "string" },
      tree: { type: "string" },
      base: { type: "string" },
    },
  });
  const fail = (why: string) => {
    console.error(`${why}\n${USAGE}`);
    process.exit(2);
  };
  if (!values.ledger) fail("no --ledger");
  const ledgerPath = values.ledger!;
  if (verb === "report") {
    if (!values.unit || !values.file) fail("report needs --unit and --file");
    const report = parseReport(await readFile(values.file!, "utf8"));
    const gaps = gapsOf(report);
    if (gaps.length) {
      console.log(
        ["GAPS (nothing written):", ...gaps.map((g) => `- ${g}`)].join("\n"),
      );
      process.exit(1);
    }
    // Compute git diff hash outside withLedgerLock so slow git subprocesses never block
    // concurrent merge-pr.ts ledger updates.
    const snapshot = await readFile(ledgerPath, "utf8");
    const preRow = findUnitsRow(snapshot, values.unit!);
    const preCheckAt = preRow.header.indexOf("check");
    const preCheckCell = preCheckAt >= 0
      ? (preRow.cells[preCheckAt] ?? "").replace(/`/g, "").trim()
      : "";
    let currentHash: string | null = null;
    if (
      PRE_CLEAR.test(preCheckCell) &&
      one(report, "STATUS") === "DONE" &&
      one(report, "Worktree") &&
      one(report, "Review head")
    ) {
      const wt = one(report, "Worktree");
      const head = one(report, "Review head").split(/\s/)[0]!;
      const startAt = preRow.header.indexOf("start sha");
      const startSha = startAt >= 0
        ? (preRow.cells[startAt] ?? "").replace(/`/g, "").trim()
        : "";
      try {
        const baseRef = await resolveDiffBase(
          wt,
          head,
          startSha,
          values.base,
        );
        currentHash = await changeHash(wt, baseRef, head);
      } catch {
        currentHash = null;
      }
    }
    const summary = await withLedgerLock(ledgerPath, async () => {
      const text = await readFile(ledgerPath, "utf8");
      const { text: out, summary: lines } = recordReport(
        text,
        values.unit!,
        report,
        { currentHash },
      );
      await writeLedger(ledgerPath, out);
      return lines;
    });
    console.log(summary.join("\n"));
  } else if (verb === "advisor-brief") {
    if (!values.unit || !values.out) {
      fail("advisor-brief needs --unit and --out");
    }
    const ledgerText = await readFile(ledgerPath, "utf8");
    const row = findUnitsRow(ledgerText, values.unit!);
    const doAt = row.header.indexOf("do file");
    const rawDo = doAt >= 0
      ? (row.cells[doAt] ?? "").replace(/`/g, "").trim()
      : "";
    const doPath = rawDo.startsWith("~/")
      ? `${process.env.HOME ?? ""}${rawDo.slice(1)}`
      : rawDo;
    let doContent: string | undefined;
    if (doPath) {
      try {
        doContent = await readFile(doPath, "utf8");
      } catch {
        doContent = undefined;
      }
    }
    let reportContent: string | undefined;
    const reportPath = values.report;
    if (reportPath) {
      try {
        reportContent = await readFile(reportPath, "utf8");
      } catch {
        reportContent = undefined;
      }
    }
    const brief = buildAdvisorBrief(ledgerText, values.unit!, {
      doPath: rawDo || undefined,
      doContent,
      reportPath,
      reportContent,
    });
    await mkdir(dirname(values.out!), { recursive: true });
    await writeFile(values.out!, brief, "utf8");
    console.log(
      `Wrote advisor brief: ${values.out!} (${Buffer.byteLength(brief)} bytes)`,
    );
  } else if (verb === "pre-clear") {
    if (!values.unit || !values.worktree || !values.tree) {
      fail("pre-clear needs --unit, --worktree and --tree");
    }
    if (!FULL_SHA.test(values.tree!)) {
      fail("--tree must be a 40-character git tree sha");
    }
    const snapshot = await readFile(ledgerPath, "utf8");
    const preRow = findUnitsRow(snapshot, values.unit!);
    const startAt = preRow.header.indexOf("start sha");
    const startSha = startAt >= 0
      ? (preRow.cells[startAt] ?? "").replace(/`/g, "").trim()
      : "";
    const baseRef = await resolveDiffBase(
      values.worktree!,
      "HEAD",
      startSha,
      values.base,
    );
    const hash = await changeHash(values.worktree!, baseRef, values.tree!);
    await withLedgerLock(ledgerPath, async () => {
      const text = await readFile(ledgerPath, "utf8");
      const row = findUnitsRow(text, values.unit!);
      await writeLedger(
        ledgerPath,
        updateRow(row, { set: { Check: `PRE_CLEAR (${hash})` } }),
      );
    });
    console.log(`unit ${values.unit}: Check set to PRE_CLEAR (${hash})`);
  } else if (verb === "set") {
    if (!values.unit || !positionals.length) {
      fail("set needs --unit and <Column>=<value>");
    }
    const set: Record<string, string> = {};
    for (const p of positionals) {
      const at = p.indexOf("=");
      if (at < 1) fail(`\`${p}\` is not <Column>=<value>`);
      set[p.slice(0, at)] = p.slice(at + 1);
    }
    await withLedgerLock(ledgerPath, async () => {
      const text = await readFile(ledgerPath, "utf8");
      await writeLedger(
        ledgerPath,
        updateRow(findUnitsRow(text, values.unit!), { set }),
      );
    });
    console.log(`unit ${values.unit}: ${Object.keys(set).join(", ")} written`);
  } else if (verb === "add") {
    if (!values.section || !positionals.length) {
      fail("add needs --section and a line");
    }
    const lines = positionals.map((l) =>
      /^(-\s|\d+\.\s)/.test(l) ? l : `- ${l}`
    );
    await withLedgerLock(ledgerPath, async () => {
      const text = await readFile(ledgerPath, "utf8");
      await writeLedger(
        ledgerPath,
        addToSection(text, values.section!, lines),
      );
    });
    console.log(`${values.section}: ${lines.length} line(s) added`);
  } else {
    fail(`unknown verb \`${verb ?? ""}\``);
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(2);
  }
}
