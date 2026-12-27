#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null
/**
 * Measures wall-clock phase breakdown, accounting closure, critical path, gate yield,
 * and friction events across recent /autopilot runs from raw Claude Code JSONL transcripts,
 * autopilot ledgers, and (with --gh) GitHub PR / workflow run timestamps.
 *
 * Usage:
 *   trace-metrics.ts [--from YYYYMMDD] [--ledger <path>] [--gh] [--json <out.json>] [--include-running]
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { run } from "../../../../agents/lib/proc.ts";

type JsonLine = {
  type?: string;
  subtype?: string;
  timestamp?: string;
  agentId?: string;
  sessionId?: string;
  uuid?: string;
  parentUuid?: string;
  message?: {
    id?: string;
    role?: string;
    model?: string;
    content?: unknown;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation?: {
        ephemeral_5m_input_tokens?: number;
        ephemeral_1h_input_tokens?: number;
      };
    };
  };
};

type ContentBlock = {
  type?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
  text?: string;
};

type SubagentMeta = {
  agentType?: string;
  worktreePath?: string;
  inheritedWorktreePath?: string;
  description?: string;
  toolUseId?: string;
  parentAgentId?: string;
  spawnDepth?: number;
  model?: string;
  finished?: boolean;
};

type AgentIndexEntry = {
  agentId: string;
  project: string;
  session: string;
  jsonl: string;
  metaPath: string;
  meta: SubagentMeta;
};

type TokenTotals = {
  input: number;
  output: number;
  cacheCreate: number;
  cache5m: number;
  cache1h: number;
  cacheRead: number;
  apiCalls: number;
  calUsd: number;
  stdUsd: number;
  cliffCount: number;
  cliffUsd: number;
  sumCtx: number;
};

type PhaseKey =
  | "spawn"
  | "setup_understand"
  | "implement_verify"
  | "review_wait"
  | "review_fix"
  | "pr_create"
  | "ci_wait"
  | "ci_fix"
  | "report_handback"
  | "goal_check_pause"
  | "question_pause"
  | "ctrl_overhead"
  | "advisor_closing"
  | "findings_rework"
  | "merge_queue_other_merge"
  | "merge_queue_other"
  | "deferred_ci_wait"
  | "merge_lock_wait"
  | "merge_lock_held"
  | "merge_pre_merge"
  | "merge_post_wait"
  | "iterate_rework"
  | "usage_limit_pause"
  | "parked_human_wait"
  | "residual_gap";

type Interval = {
  start: number;
  end: number;
  phase: PhaseKey;
  detail?: string;
};

type GhPrData = {
  number: number;
  repo: string;
  url: string;
  state: string;
  createdAt: string;
  mergedAt: string | null;
  mergeCommitSha: string | null;
  commitCount: number;
  additions: number;
  deletions: number;
  changedFiles: number;
  checks: {
    name: string;
    startedAt: string | null;
    completedAt: string | null;
    conclusion: string | null;
  }[];
  postMergeRuns: {
    name: string;
    createdAt: string;
    updatedAt: string;
    runStartedAt: string | null;
    conclusion: string | null;
  }[];
};

type ReviewerRecord = {
  agentId: string;
  parentUnitKey: string;
  runName: string;
  agentType: string;
  description: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  verdict: "PASS" | "OPEN_OR_FIX" | "UNKNOWN";
  triggeredCodeEditAfter: boolean;
  isRecheck: boolean;
  recheckKind?: "fix_recheck" | "post_rework_full_review";
  tokens: TokenTotals;
  model: string;
};

type AdvisorCallRecord = {
  runName: string;
  unitNum: string | null;
  kind: "contract" | "question" | "closing_1" | "closing_2" | "failure" | "final" | "briefing" | "other";
  startMs: number;
  endMs: number;
  durationMs: number;
  verdict: string;
};

type FrictionEvent = {
  runName: string;
  unitKey: string;
  category:
    | "classifier_or_hook_denial"
    | "worktree_isolation_refusal"
    | "bash_error"
    | "watch_pr_non_pass"
    | "merge_pr_non_done"
    | "findings_rework"
    | "iterate_rework"
    | "worktree_recreated"
    | "parked_item"
    | "review_recheck";
  durationMs: number;
  detail: string;
};

type UnitMetrics = {
  runName: string;
  repo: string;
  unitNum: string;
  title: string;
  agentIds: string[];
  model: "sonnet" | "opus" | "unknown";
  prShape: "standalone" | "stack";
  state: string;
  prUrl: string | null;
  prNumber: number | null;
  hasReviewHunks: boolean;
  parkedForMerge: boolean;
  dispatchMs: number;
  firstUnitEventMs: number | null;
  unitFirstHandbackMs: number | null;
  mergedAtMs: number | null;
  doneMs: number;
  totalSpanMs: number;
  activeSpanMs: number; // totalSpanMs - parked_human_wait
  prSpanMs: number | null; // mergedAtMs - dispatchMs
  phases: Record<PhaseKey, number>;
  residualPct: number;
  reviewCount: number;
  reviewRecheckCount: number;
  breakerCount: number;
  securityCount: number;
  findingsCount: number;
  iterateCount: number;
  questionCount: number;
  watchPrCount: number;
  watchPrTotalMs: number;
  ghCiActualMs: number | null;
  ghPostMergeRunMs: number | null;
  mergePrCalls: { startMs: number; endMs: number; exitCode: number | null; summary: string }[];
  preEditBuildMs: number;
  findingsInner: { workMs: number; reviewMs: number; ciMs: number };
  iterateInner: { workMs: number; reviewMs: number; ciMs: number };
  tokens: TokenTotals;
  reviewerTokens: TokenTotals;
  additions: number | null;
  deletions: number | null;
  changedFiles: number | null;
  reconciled: boolean;
};

type RunSummary = {
  runName: string;
  ledgerPath: string;
  repo: string;
  status: string;
  advisorId: string | null;
  unitCount: number;
  doneUnitCount: number;
  tracedUnitCount: number;
  rawWallMs: number;
  activeWallMs: number;
  cleanupMs: number;
  mergeLockHeldMs: number;
  laneCap: number;
  avgActiveUnits: number;
  laneUnderfilledWhileReadyMs: number;
  parkedCount: number;
  advisorTokens: TokenTotals;
  controllerTokens: TokenTotals;
  units: UnitMetrics[];
};

const EMPTY_PHASES = (): Record<PhaseKey, number> => ({
  spawn: 0,
  setup_understand: 0,
  implement_verify: 0,
  review_wait: 0,
  review_fix: 0,
  pr_create: 0,
  ci_wait: 0,
  ci_fix: 0,
  report_handback: 0,
  goal_check_pause: 0,
  question_pause: 0,
  ctrl_overhead: 0,
  advisor_closing: 0,
  findings_rework: 0,
  merge_queue_other_merge: 0,
  merge_queue_other: 0,
  deferred_ci_wait: 0,
  merge_lock_wait: 0,
  merge_lock_held: 0,
  merge_pre_merge: 0,
  merge_post_wait: 0,
  iterate_rework: 0,
  usage_limit_pause: 0,
  parked_human_wait: 0,
  residual_gap: 0,
});

const emptyTokens = (): TokenTotals => ({
  input: 0,
  output: 0,
  cacheCreate: 0,
  cache5m: 0,
  cache1h: 0,
  cacheRead: 0,
  apiCalls: 0,
  calUsd: 0,
  stdUsd: 0,
  cliffCount: 0,
  cliffUsd: 0,
  sumCtx: 0,
});

function addTokens(dst: TokenTotals, src: TokenTotals) {
  dst.input += src.input;
  dst.output += src.output;
  dst.cacheCreate += src.cacheCreate;
  dst.cache5m += src.cache5m;
  dst.cache1h += src.cache1h;
  dst.cacheRead += src.cacheRead;
  dst.apiCalls += src.apiCalls;
  dst.calUsd += src.calUsd;
  dst.stdUsd += src.stdUsd;
  dst.cliffCount += src.cliffCount;
  dst.cliffUsd += src.cliffUsd;
  dst.sumCtx += src.sumCtx;
}

function modelRates(model: string): {
  cal: { inM: number; outM: number; c5m: number; c1h: number; cr: number };
  std: { inM: number; outM: number; c5m: number; c1h: number; cr: number };
} {
  if (model.includes("fable")) {
    return {
      cal: { inM: 5.0, outM: 25.0, c5m: 6.25, c1h: 10.0, cr: 0.5 },
      std: { inM: 15.0, outM: 75.0, c5m: 18.75, c1h: 30.0, cr: 1.5 },
    };
  }
  if (model.includes("opus")) {
    return {
      cal: { inM: 3.0, outM: 15.0, c5m: 3.75, c1h: 6.0, cr: 0.3 },
      std: { inM: 5.0, outM: 25.0, c5m: 6.25, c1h: 10.0, cr: 0.5 },
    };
  }
  if (model.includes("haiku")) {
    return {
      cal: { inM: 1.0, outM: 5.0, c5m: 1.25, c1h: 2.0, cr: 0.1 },
      std: { inM: 1.0, outM: 5.0, c5m: 1.25, c1h: 2.0, cr: 0.1 },
    };
  }
  return {
    cal: { inM: 1.5, outM: 7.5, c5m: 1.875, c1h: 3.0, cr: 0.15 },
    std: { inM: 3.0, outM: 15.0, c5m: 3.75, c1h: 6.0, cr: 0.3 },
  };
}

function parseJsonl(path: string): JsonLine[] {
  const raw = readFileSync(path, "utf8");
  const out: JsonLine[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as JsonLine);
    } catch {
      // Ignore truncated trailing line on live sessions
    }
  }
  return out;
}

function extractTokens(lines: JsonLine[], minMs?: number, maxMs?: number): { tokens: TokenTotals; model: string } {
  const byMsgId = new Map<
    string,
    {
      ts: number;
      input: number;
      output: number;
      cacheCreate: number;
      cache5m: number;
      cache1h: number;
      cacheRead: number;
      model: string;
    }
  >();
  let fallbackModel = "unknown";
  for (const l of lines) {
    if (l.type !== "assistant" || !l.message?.usage) continue;
    const ts = l.timestamp ? Date.parse(l.timestamp) : NaN;
    if (minMs !== undefined && !Number.isNaN(ts) && ts < minMs) continue;
    if (maxMs !== undefined && !Number.isNaN(ts) && ts > maxMs) continue;
    const id = l.message.id ?? `${l.uuid ?? Math.random()}`;
    const u = l.message.usage;
    const m = l.message.model ?? fallbackModel;
    if (m !== "unknown") fallbackModel = m;
    const cacheCreate = u.cache_creation_input_tokens ?? 0;
    let cache5m = u.cache_creation?.ephemeral_5m_input_tokens ?? 0;
    let cache1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
    if (cache5m === 0 && cache1h === 0 && cacheCreate > 0) cache5m = cacheCreate;
    const prev = byMsgId.get(id);
    const cur = {
      ts: Number.isNaN(ts) ? (prev?.ts ?? 0) : ts,
      input: u.input_tokens ?? 0,
      output: u.output_tokens ?? 0,
      cacheCreate,
      cache5m,
      cache1h,
      cacheRead: u.cache_read_input_tokens ?? 0,
      model: m,
    };
    if (!prev || cur.output >= prev.output) {
      byMsgId.set(id, cur);
    }
  }
  const sorted = [...byMsgId.values()].sort((a, b) => a.ts - b.ts);
  const totals = emptyTokens();
  let prevTs = 0;
  for (const v of sorted) {
    const { cal, std } = modelRates(v.model);
    totals.input += v.input;
    totals.output += v.output;
    totals.cacheCreate += v.cacheCreate;
    totals.cache5m += v.cache5m;
    totals.cache1h += v.cache1h;
    totals.cacheRead += v.cacheRead;
    totals.apiCalls += 1;
    totals.calUsd += (v.input * cal.inM + v.output * cal.outM + v.cache5m * cal.c5m + v.cache1h * cal.c1h + v.cacheRead * cal.cr) / 1e6;
    totals.stdUsd += (v.input * std.inM + v.output * std.outM + v.cache5m * std.c5m + v.cache1h * std.c1h + v.cacheRead * std.cr) / 1e6;
    totals.sumCtx += v.input + v.cache5m + v.cache1h + v.cacheRead;
    if (prevTs > 0 && v.ts > 0 && v.ts - prevTs > 5 * 60_000 && v.cache5m > 15_000) {
      totals.cliffCount += 1;
      totals.cliffUsd += (v.cache5m * cal.c5m) / 1e6;
    }
    if (v.ts > 0) prevTs = v.ts;
  }
  return { tokens: totals, model: fallbackModel };
}

function parseTs(ts?: string): number | null {
  if (!ts) return null;
  const n = Date.parse(ts);
  return Number.isNaN(n) ? null : n;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        if (typeof b === "string") return b;
        if (b && typeof b === "object" && "text" in b && typeof (b as { text: unknown }).text === "string") {
          return (b as { text: string }).text;
        }
        return "";
      })
      .join("\n");
  }
  return "";
}

function buildAgentIndex(projectsDir: string): Map<string, AgentIndexEntry> {
  const index = new Map<string, AgentIndexEntry>();
  if (!existsSync(projectsDir)) return index;
  for (const proj of readdirSync(projectsDir)) {
    const pdir = join(projectsDir, proj);
    if (!statSync(pdir).isDirectory()) continue;
    for (const entry of readdirSync(pdir)) {
      const subDir = join(pdir, entry, "subagents");
      if (!existsSync(subDir) || !statSync(subDir).isDirectory()) continue;
      for (const f of readdirSync(subDir)) {
        const m = f.match(/^agent-([a-f0-9]+)\.jsonl$/);
        if (!m) continue;
        const agentId = m[1]!;
        const metaPath = join(subDir, `agent-${agentId}.meta.json`);
        let meta: SubagentMeta = {};
        if (existsSync(metaPath)) {
          try {
            meta = JSON.parse(readFileSync(metaPath, "utf8")) as SubagentMeta;
          } catch {
            // ignore
          }
        }
        index.set(agentId, {
          agentId,
          project: proj,
          session: entry,
          jsonl: join(subDir, f),
          metaPath,
          meta,
        });
      }
    }
  }
  return index;
}

type ParsedLedgerUnit = {
  unitNum: string;
  title: string;
  agentIds: string[];
  modelCol: string;
  prUrl: string | null;
  prRepo: string | null;
  prNumber: number | null;
  state: string;
  checkCol: string;
  reviewCol: string;
};

type ParsedLedger = {
  runName: string;
  path: string;
  status: string;
  advisorId: string | null;
  laneCap: number;
  prShapeDefault: "standalone" | "stack";
  stackUnits: Set<string>;
  units: ParsedLedgerUnit[];
  reviewHunkUnits: Set<string>;
  parkedMergeUnits: Set<string>;
  parkedCount: number;
};

function splitMdRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split(/(?<!\\)\|/)
    .map((c) => c.trim());
}

function parseLedger(path: string): ParsedLedger {
  const txt = readFileSync(path, "utf8");
  const runName = basename(path).replace(/\.autopilot\.md$/, "");
  const status = txt.match(/^Status:\s*(\S+)/m)?.[1] ?? "unknown";
  const advisorId = txt.match(/^Advisor:\s*([a-f0-9]+)/m)?.[1] ?? null;

  const lanesSection = txt.split(/^###\s+Parallel lanes\b/m)[1]?.split(/^##/m)[0] ?? "";
  const capMatch = lanesSection.match(/cap:\s*(\d+)/i) ?? lanesSection.match(/最大\s*(\d+)/);
  const laneCap = capMatch ? Number(capMatch[1]) : 3;

  const prShapeSection = txt.split(/^###\s+PR shape\b/m)[1]?.split(/^##/m)[0] ?? "";
  const stackUnits = new Set<string>();
  const stripNegatedStack = (s: string) =>
    s.replace(/(?:stack\s*なし|no\s+stack|without\s+(?:a\s+)?stack|not\s+(?:a\s+)?stack|スタックなし|スタック不要)/gi, "");
  const positivePrShape = stripNegatedStack(prShapeSection);
  const prShapeDefault: "standalone" | "stack" = /\bstack\b|スタック/i.test(positivePrShape) && !/own PR/i.test(positivePrShape)
    ? "stack"
    : "standalone";
  for (const line of prShapeSection.split("\n")) {
    const cleaned = stripNegatedStack(line);
    if (/\bstack\b|スタック/i.test(cleaned) && !/\bown PR\b/i.test(cleaned)) {
      for (const m of cleaned.matchAll(/\b(?:unit\s*|#)?(\d+)\b/gi)) {
        stackUnits.add(m[1]!);
      }
    }
  }

  const unitsSection = txt.split(/^##\s+Units\b/m)[1]?.split(/^##\s+/m)[0] ?? "";
  const tableLines = unitsSection.split("\n").filter((l) => l.trim().startsWith("|"));
  const units: ParsedLedgerUnit[] = [];
  if (tableLines.length >= 3) {
    const headers = splitMdRow(tableLines[0]!).map((h) => h.toLowerCase());
    const col = (name: string) => headers.indexOf(name);
    for (const rowLine of tableLines.slice(2)) {
      const cells = splitMdRow(rowLine);
      const unitNum = cells[0] ?? "";
      if (!unitNum) continue;
      const get = (name: string) => {
        const i = col(name);
        return i >= 0 ? (cells[i] ?? "") : "";
      };
      const agentCell = get("agent");
      const agentIds = [...agentCell.matchAll(/\b(a[0-9a-f]{16})\b/g)].map((m) => m[1]!);
      const prCell = get("pr");
      const urlMatch = prCell.match(/https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/);
      units.push({
        unitNum,
        title: get("unit"),
        agentIds,
        modelCol: get("model").toLowerCase(),
        prUrl: urlMatch ? urlMatch[0] : null,
        prRepo: urlMatch ? urlMatch[1]! : null,
        prNumber: urlMatch ? Number(urlMatch[2]) : null,
        state: get("state"),
        checkCol: get("check"),
        reviewCol: get("review"),
      });
    }
  }

  const hunksSection = txt.split(/^##\s+Review hunks\b/m)[1]?.split(/^##\s+/m)[0] ?? "";
  const reviewHunkUnits = new Set<string>();
  const parkedMergeUnits = new Set<string>();
  for (const l of hunksSection.split("\n")) {
    const m = l.match(/^\s*-\s*(?:unit\s*)?#?(\d+)\b/i);
    if (m) {
      reviewHunkUnits.add(m[1]!);
      if (/parked|取り消せない操作/i.test(l)) parkedMergeUnits.add(m[1]!);
    }
  }

  const parkedSection = txt.split(/^##\s+Parked\b/m)[1]?.split(/^##\s+/m)[0] ?? "";
  const parkedItems = parkedSection
    .split("\n")
    .filter((l) => /^\s*(?:\d+\.|-)\s+\S/.test(l) && !/^\s*-\s*(?:none|なし)\s*$/i.test(l));

  return {
    runName,
    path,
    status,
    advisorId,
    laneCap,
    prShapeDefault,
    stackUnits,
    units,
    reviewHunkUnits,
    parkedMergeUnits,
    parkedCount: parkedItems.length,
  };
}

// ---- GitHub cache ----

const GH_CACHE_DIR = join(homedir(), ".cache/autopilot-metrics/gh");

async function fetchGhPr(repo: string, prNumber: number): Promise<GhPrData | null> {
  mkdirSync(GH_CACHE_DIR, { recursive: true });
  const cacheFile = join(GH_CACHE_DIR, `${repo.replace("/", "__")}__pr_${prNumber}.json`);
  if (existsSync(cacheFile)) {
    try {
      return JSON.parse(readFileSync(cacheFile, "utf8")) as GhPrData;
    } catch {
      // re-fetch
    }
  }
  const r = await run("gh", [
    "pr",
    "view",
    String(prNumber),
    "-R",
    repo,
    "--json",
    "number,url,state,createdAt,mergedAt,mergeCommit,commits,additions,deletions,changedFiles,statusCheckRollup",
  ]);
  if (r.code !== 0) return null;
  const raw = JSON.parse(r.stdout) as {
    number: number;
    url: string;
    state: string;
    createdAt: string;
    mergedAt: string | null;
    mergeCommit?: { oid?: string } | null;
    commits?: unknown[];
    additions?: number;
    deletions?: number;
    changedFiles?: number;
    statusCheckRollup?: {
      name?: string;
      context?: string;
      startedAt?: string | null;
      completedAt?: string | null;
      conclusion?: string | null;
    }[];
  };
  const mergeSha = raw.mergeCommit?.oid ?? null;
  let postMergeRuns: GhPrData["postMergeRuns"] = [];
  if (mergeSha) {
    const rr = await run("gh", [
      "run",
      "list",
      "-R",
      repo,
      "--commit",
      mergeSha,
      "-L",
      "30",
      "--json",
      "workflowName,createdAt,updatedAt,startedAt,conclusion",
    ]);
    if (rr.code === 0) {
      try {
        const parsed = JSON.parse(rr.stdout) as {
          workflowName?: string;
          createdAt?: string;
          updatedAt?: string;
          startedAt?: string;
          conclusion?: string;
        }[];
        postMergeRuns = parsed.map((x) => ({
          name: x.workflowName ?? "unknown",
          createdAt: x.createdAt ?? "",
          updatedAt: x.updatedAt ?? "",
          runStartedAt: x.startedAt ?? null,
          conclusion: x.conclusion ?? null,
        }));
      } catch {
        // ignore
      }
    }
  }
  const data: GhPrData = {
    number: raw.number,
    repo,
    url: raw.url,
    state: raw.state,
    createdAt: raw.createdAt,
    mergedAt: raw.mergedAt,
    mergeCommitSha: mergeSha,
    commitCount: raw.commits?.length ?? 0,
    additions: raw.additions ?? 0,
    deletions: raw.deletions ?? 0,
    changedFiles: raw.changedFiles ?? 0,
    checks: (raw.statusCheckRollup ?? []).map((c) => ({
      name: c.name ?? c.context ?? "check",
      startedAt: c.startedAt ?? null,
      completedAt: c.completedAt ?? null,
      conclusion: c.conclusion ?? null,
    })),
    postMergeRuns,
  };
  writeFileSync(cacheFile, JSON.stringify(data, null, 2));
  return data;
}

// ---- Controller parsing ----

type CtrlToolCall = {
  id: string;
  name: string;
  input: Record<string, unknown>;
  startMs: number;
  resultMs: number | null;
  notifMs: number | null;
  notifStatus: string | null;
  notifSummary: string | null;
  notifResult: string | null;
  resultText: string;
  isError: boolean;
};

type CtrlAgentMessage = {
  from: string;
  ts: number;
  text: string;
};

type ParsedController = {
  lines: JsonLine[];
  toolCalls: CtrlToolCall[];
  agentMessages: CtrlAgentMessage[];
  agentDispatchByToolId: Map<string, CtrlToolCall>;
};

function parseController(ctrlPath: string): ParsedController {
  const lines = parseJsonl(ctrlPath);
  const callsById = new Map<string, CtrlToolCall>();
  const toolCalls: CtrlToolCall[] = [];
  const agentMessages: CtrlAgentMessage[] = [];

  for (const l of lines) {
    const ts = parseTs(l.timestamp);
    if (ts === null) continue;
    if (l.type === "assistant" && Array.isArray(l.message?.content)) {
      for (const b of l.message.content as ContentBlock[]) {
        if (b.type === "tool_use" && b.id && b.name) {
          const call: CtrlToolCall = {
            id: b.id,
            name: b.name,
            input: b.input ?? {},
            startMs: ts,
            resultMs: null,
            notifMs: null,
            notifStatus: null,
            notifSummary: null,
            notifResult: null,
            resultText: "",
            isError: false,
          };
          callsById.set(b.id, call);
          toolCalls.push(call);
        }
      }
    } else if (l.type === "user") {
      const content = l.message?.content;
      if (Array.isArray(content)) {
        for (const b of content as ContentBlock[]) {
          if (b.type === "tool_result" && b.tool_use_id) {
            const call = callsById.get(b.tool_use_id);
            if (call) {
              call.resultMs = ts;
              call.resultText = textOf(b.content);
              call.isError = Boolean(b.is_error);
            }
          }
        }
      } else if (typeof content === "string") {
        // Check task-notification
        if (content.includes("<task-notification>")) {
          const tid = content.match(/<tool-use-id>([^<]+)<\/tool-use-id>/)?.[1];
          const status = content.match(/<status>([^<]+)<\/status>/)?.[1] ?? null;
          const summary = content.match(/<summary>([^<]+)<\/summary>/)?.[1] ?? null;
          const resBody = content.match(/<result>([\s\S]*?)<\/result>/)?.[1] ?? null;
          if (tid) {
            const call = callsById.get(tid);
            if (call) {
              call.notifMs = call.notifMs ?? ts;
              call.notifStatus = status ?? call.notifStatus;
              call.notifSummary = summary ?? call.notifSummary;
              call.notifResult = resBody ?? call.notifResult;
            }
          }
        }
        // Check agent-message
        for (const m of content.matchAll(/<agent-message\s+from="([a-f0-9]+)"[^>]*>([\s\S]*?)(?:<\/agent-message>|$)/g)) {
          agentMessages.push({
            from: m[1]!,
            ts,
            text: m[2]!.trim(),
          });
        }
      }
    } else {
      // Mid-turn absorbed notifications land as queue-operation (enqueue) or attachment (queued_command),
      // never as type: "user", so parse both <task-notification> and <agent-message> from them too.
      const extraText =
        l.type === "queue-operation" && (l as Record<string, unknown>).operation === "enqueue" && typeof (l as Record<string, unknown>).content === "string"
          ? ((l as Record<string, unknown>).content as string)
          : l.type === "attachment" && typeof ((l as Record<string, unknown>).attachment as Record<string, unknown> | undefined)?.prompt === "string"
          ? (((l as Record<string, unknown>).attachment as Record<string, unknown>).prompt as string)
          : null;
      if (extraText) {
        if (extraText.includes("<task-notification>")) {
          const tid = extraText.match(/<tool-use-id>([^<]+)<\/tool-use-id>/)?.[1];
          const status = extraText.match(/<status>([^<]+)<\/status>/)?.[1] ?? null;
          const summary = extraText.match(/<summary>([^<]+)<\/summary>/)?.[1] ?? null;
          const resBody = extraText.match(/<result>([\s\S]*?)<\/result>/)?.[1] ?? null;
          if (tid) {
            const call = callsById.get(tid);
            if (call) {
              call.notifMs = call.notifMs ?? ts;
              call.notifStatus = status ?? call.notifStatus;
              call.notifSummary = summary ?? call.notifSummary;
              call.notifResult = resBody ?? call.notifResult;
            }
          }
        }
        for (const m of extraText.matchAll(/<agent-message\s+from="([a-f0-9]+)"[^>]*>([\s\S]*?)(?:<\/agent-message>|$)/g)) {
          agentMessages.push({
            from: m[1]!,
            ts,
            text: m[2]!.trim(),
          });
        }
      }
    }
  }

  const agentDispatchByToolId = new Map<string, CtrlToolCall>();
  for (const c of toolCalls) {
    if (c.name === "Agent") agentDispatchByToolId.set(c.id, c);
  }
  return { lines, toolCalls, agentMessages, agentDispatchByToolId };
}

// ---- Unit timeline reconstruction ----

type UnitEvent = {
  ts: number;
  kind:
    | "user_prompt"
    | "controller_msg"
    | "tool_call"
    | "tool_result"
    | "reviewer_msg"
    | "bg_notif"
    | "handback"
    | "usage_limit"
    | "assistant_text";
  toolId?: string;
  toolName?: string;
  input?: Record<string, unknown>;
  isError?: boolean;
  text?: string;
  fromAgent?: string;
};

function parseUnitEvents(jsonlPath: string): {
  lines: JsonLine[];
  events: UnitEvent[];
  firstTs: number | null;
  lastTs: number | null;
} {
  const lines = parseJsonl(jsonlPath);
  const events: UnitEvent[] = [];
  let firstTs: number | null = null;
  let lastTs: number | null = null;

  for (const l of lines) {
    const ts = parseTs(l.timestamp);
    if (ts === null) continue;
    if (l.type === "user" || l.type === "assistant") {
      if (firstTs === null) firstTs = ts;
      lastTs = ts;
    }
    if (l.type === "assistant" && Array.isArray(l.message?.content)) {
      for (const b of l.message.content as ContentBlock[]) {
        if (b.type === "tool_use" && b.name) {
          events.push({
            ts,
            kind: b.name === "SubagentHandback" ? "handback" : "tool_call",
            toolId: b.id,
            toolName: b.name,
            input: b.input ?? {},
            text: b.name === "SubagentHandback" ? JSON.stringify(b.input ?? {}) : undefined,
          });
        } else if (b.type === "text" && b.text) {
          if (/You've hit your .*limit|usage limit|rate limit.*resets/i.test(b.text)) {
            events.push({ ts, kind: "usage_limit", text: b.text });
          } else {
            events.push({ ts, kind: "assistant_text", text: b.text.slice(0, 200) });
          }
        }
      }
    } else if (l.type === "user") {
      const content = l.message?.content;
      if (typeof content === "string") {
        if (content.includes("<agent-message")) {
          const from = content.match(/<agent-message\s+from="([a-f0-9]+)"/)?.[1];
          events.push({ ts, kind: "reviewer_msg", fromAgent: from, text: content });
        } else if (content.includes("<task-notification>") || content.includes("[SYSTEM NOTIFICATION")) {
          events.push({ ts, kind: "bg_notif", text: content });
        } else if (content.startsWith("You are unit ")) {
          events.push({ ts, kind: "user_prompt", text: content });
        } else if (/^(?:CLEAR|ANSWER|PARK|FINDINGS|ITERATE|HYPOTHESIS)\b/.test(content.trim())) {
          events.push({ ts, kind: "controller_msg", text: content.trim() });
        } else if (!content.startsWith("<system-reminder>")) {
          events.push({ ts, kind: "controller_msg", text: content.trim() });
        }
      } else if (Array.isArray(content)) {
        for (const b of content as ContentBlock[]) {
          if (b.type === "tool_result") {
            events.push({
              ts,
              kind: "tool_result",
              toolId: b.tool_use_id,
              isError: Boolean(b.is_error),
              text: textOf(b.content),
            });
          }
        }
      }
    } else {
      const extraText =
        l.type === "queue-operation" && (l as Record<string, unknown>).operation === "enqueue" && typeof (l as Record<string, unknown>).content === "string"
          ? ((l as Record<string, unknown>).content as string)
          : l.type === "attachment" && typeof ((l as Record<string, unknown>).attachment as Record<string, unknown> | undefined)?.prompt === "string"
          ? (((l as Record<string, unknown>).attachment as Record<string, unknown>).prompt as string)
          : null;
      if (extraText) {
        if (extraText.includes("<agent-message")) {
          const from = extraText.match(/<agent-message\s+from="([a-f0-9]+)"/)?.[1];
          events.push({ ts, kind: "reviewer_msg", fromAgent: from, text: extraText });
        } else if (extraText.includes("<task-notification>") || extraText.includes("[SYSTEM NOTIFICATION")) {
          events.push({ ts, kind: "bg_notif", text: extraText });
        }
      }
    }
  }
  return { lines, events, firstTs, lastTs };
}

function isRepoEditEvent(e: UnitEvent): boolean {
  if (e.kind !== "tool_call") return false;
  if (e.toolName === "Edit" || e.toolName === "Write" || e.toolName === "MultiEdit") {
    const fp = String(e.input?.file_path ?? "");
    if (fp.includes("/.claude/plans/") || fp.startsWith("/tmp/")) return false;
    return true;
  }
  if (e.toolName === "Bash") {
    const cmd = String(e.input?.command ?? "");
    // Explicit repo write scripts (excluding /tmp/ and .claude/plans)
    if (/\b(?:sed\s+-i|git\s+apply|bun\s+\/tmp\/autopilot-.*edit)/.test(cmd)) return true;
  }
  return false;
}

function isReviewerCall(e: UnitEvent): boolean {
  if (e.kind !== "tool_call" || e.toolName !== "Agent") return false;
  const st = String(e.input?.subagent_type ?? "");
  return ["code-reviewer", "security-auditor", "breaker-reviewer"].includes(st);
}

function isWatchPrCall(e: UnitEvent): boolean {
  if (e.kind !== "tool_call" || e.toolName !== "Bash") return false;
  const cmd = String(e.input?.command ?? "");
  return cmd.includes("watch-pr.ts");
}

function isPreEditBuildCmd(cmd: string): boolean {
  return /\b(?:cargo\s+(?:build|test|check)|nix\s+develop|bun\s+install|npm\s+(?:ci|install|run\s+build)|pnpm\s+install|go\s+(?:build|test)|flutter\s+build|gradle)\b/.test(
    cmd,
  );
}

function classifyReviewerVerdict(lines: JsonLine[]): "PASS" | "OPEN_OR_FIX" | "UNKNOWN" {
  // Look at final assistant text or SubagentHandback
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    if (l.type !== "assistant" || !Array.isArray(l.message?.content)) continue;
    let combined = "";
    for (const b of l.message.content as ContentBlock[]) {
      if (b.type === "text" && b.text) combined += "\n" + b.text;
      if (b.type === "tool_use" && b.name === "SubagentHandback") {
        combined += "\n" + JSON.stringify(b.input ?? {});
      }
    }
    if (!combined.trim()) continue;
    if (/\b(?:MUST_FIX|BLOCK|FAIL|CHANGES_REQUESTED|VERDICT:\s*OPEN|OPEN)\b/i.test(combined)) {
      // Distinguish "no MUST_FIX" or "0 MUST_FIX"
      const hasPass = /\b(?:VERDICT:\s*PASS|VERDICT:\s*CLEAR|PASS|APPROVED|NO_FINDINGS|0\s+MUST_FIX)\b/i.test(combined);
      const hasRealMustFix = /(?:^|\n|\*\*)\s*(?:MUST_FIX|BLOCKER|CRITICAL)\b/im.test(combined) &&
        !/MUST_FIX\s*[:：]\s*(?:none|0|なし)/i.test(combined);
      if (hasRealMustFix) return "OPEN_OR_FIX";
      if (hasPass) return "PASS";
      return "OPEN_OR_FIX";
    }
    if (/\b(?:PASS|APPROVED|LGTM|CLEAN|NO\s+ISSUES|CLEAR)\b/i.test(combined)) {
      return "PASS";
    }
  }
  return "UNKNOWN";
}

const UNIT_ACTIVE_PHASES = new Set<PhaseKey>([
  "spawn",
  "setup_understand",
  "implement_verify",
  "review_wait",
  "review_fix",
  "pr_create",
  "ci_wait",
  "ci_fix",
  "report_handback",
  "goal_check_pause",
  "question_pause",
  "findings_rework",
  "iterate_rework",
]);

function paintIntervalsDetailed(
  startMs: number,
  endMs: number,
  intervals: Interval[],
  defaultPhase: PhaseKey,
): { phases: Record<PhaseKey, number>; activeWorkSpans: [number, number][] } {
  const res = EMPTY_PHASES();
  const activeWorkSpans: [number, number][] = [];
  if (endMs <= startMs) return { phases: res, activeWorkSpans };
  const pts = new Set<number>([startMs, endMs]);
  for (const iv of intervals) {
    const s = Math.max(startMs, Math.min(endMs, iv.start));
    const e = Math.max(startMs, Math.min(endMs, iv.end));
    if (e > s) {
      pts.add(s);
      pts.add(e);
    }
  }
  const sorted = [...pts].sort((a, b) => a - b);
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    const mid = (a + b) / 2;
    let chosen: PhaseKey = defaultPhase;
    for (const iv of intervals) {
      if (iv.start <= mid && mid <= iv.end) {
        chosen = iv.phase;
      }
    }
    res[chosen] += b - a;
    if (UNIT_ACTIVE_PHASES.has(chosen)) {
      const prev = activeWorkSpans[activeWorkSpans.length - 1];
      if (prev && prev[1] === a) prev[1] = b;
      else activeWorkSpans.push([a, b]);
    }
  }
  return { phases: res, activeWorkSpans };
}

function paintIntervals(
  startMs: number,
  endMs: number,
  intervals: Interval[],
  defaultPhase: PhaseKey,
): Record<PhaseKey, number> {
  return paintIntervalsDetailed(startMs, endMs, intervals, defaultPhase).phases;
}

// Compute inner breakdown of a rework slice (FINDINGS or ITERATE) inside a unit's event stream
function sliceInnerBreakdown(
  events: UnitEvent[],
  sliceStart: number,
  sliceEnd: number,
  reviewerSpans: { startMs: number; endMs: number }[],
): { workMs: number; reviewMs: number; ciMs: number } {
  const ivs: Interval[] = [];
  for (const r of reviewerSpans) {
    if (r.endMs > sliceStart && r.startMs < sliceEnd) {
      ivs.push({ start: r.startMs, end: r.endMs, phase: "review_wait" });
    }
  }
  // Find watch-pr.ts spans inside [sliceStart, sliceEnd]
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    if (e.ts < sliceStart || e.ts > sliceEnd) continue;
    if (isWatchPrCall(e)) {
      // Find completion: bg_notif or tool_result matching toolId
      let end = sliceEnd;
      const isBg = Boolean(e.input?.run_in_background);
      for (let j = i + 1; j < events.length; j++) {
        const ej = events[j]!;
        if (ej.ts > sliceEnd) break;
        if (isBg && ej.kind === "bg_notif" && (!e.toolId || ej.text?.includes(e.toolId) || ej.text?.includes("watch-pr"))) {
          end = ej.ts;
          break;
        }
        if (!isBg && ej.kind === "tool_result" && ej.toolId === e.toolId) {
          end = ej.ts;
          break;
        }
        if (ej.kind === "handback") {
          end = ej.ts;
          break;
        }
      }
      ivs.push({ start: e.ts, end, phase: "ci_wait" });
    }
  }
  const painted = paintIntervals(sliceStart, sliceEnd, ivs, "implement_verify");
  return {
    workMs: painted.implement_verify,
    reviewMs: painted.review_wait,
    ciMs: painted.ci_wait,
  };
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function fmtMin(ms: number): string {
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(0)}s`;
  return `${(sec / 60).toFixed(1)}m`;
}

function fmtPct(num: number, den: number): string {
  if (den <= 0) return "0.0%";
  return `${((num / den) * 100).toFixed(1)}%`;
}

// ---- Main analysis ----

async function main() {
  const { values } = parseArgs({
    options: {
      from: { type: "string", default: "20261213" },
      ledger: { type: "string" },
      gh: { type: "boolean", default: false },
      json: { type: "string" },
      "include-running": { type: "boolean", default: false },
    },
  });

  const home = homedir();
  const plansDir = join(home, ".claude/plans");
  const projectsDir = join(home, ".claude/projects");
  const agentIndex = buildAgentIndex(projectsDir);

  let ledgerFiles: string[];
  if (values.ledger) {
    ledgerFiles = [values.ledger];
  } else {
    ledgerFiles = readdirSync(plansDir)
      .filter((f) => f.endsWith(".autopilot.md") && f >= values.from!)
      .sort()
      .map((f) => join(plansDir, f));
  }

  // Group depth-2 reviewers by parentAgentId
  const childrenByParent = new Map<string, AgentIndexEntry[]>();
  for (const entry of agentIndex.values()) {
    if (entry.meta.parentAgentId) {
      const list = childrenByParent.get(entry.meta.parentAgentId) ?? [];
      list.push(entry);
      childrenByParent.set(entry.meta.parentAgentId, list);
    }
  }

  // Cache parsed controllers per session path
  const ctrlCache = new Map<string, ParsedController>();
  const getMergedController = (project: string, primarySession: string, ledgerFileName: string): ParsedController | null => {
    const projDir = join(projectsDir, project);
    const sessionFiles: string[] = [];
    if (existsSync(projDir)) {
      for (const f of readdirSync(projDir)) {
        if (!f.endsWith(".jsonl")) continue;
        const full = join(projDir, f);
        if (f === `${primarySession}.jsonl`) {
          sessionFiles.push(full);
          continue;
        }
        try {
          if (readFileSync(full, "utf8").includes(ledgerFileName)) {
            sessionFiles.push(full);
          }
        } catch {
          // ignore
        }
      }
    }
    if (sessionFiles.length === 0) return null;
    if (sessionFiles.length === 1) {
      let cached = ctrlCache.get(sessionFiles[0]!);
      if (!cached) {
        cached = parseController(sessionFiles[0]!);
        ctrlCache.set(sessionFiles[0]!, cached);
      }
      return cached;
    }
    const merged: ParsedController = {
      lines: [],
      toolCalls: [],
      agentMessages: [],
      agentDispatchByToolId: new Map(),
    };
    const seenToolIds = new Set<string>();
    const seenMsgKeys = new Set<string>();
    for (const sf of sessionFiles) {
      let cached = ctrlCache.get(sf);
      if (!cached) {
        cached = parseController(sf);
        ctrlCache.set(sf, cached);
      }
      merged.lines.push(...cached.lines);
      for (const tc of cached.toolCalls) {
        if (seenToolIds.has(tc.id)) continue;
        seenToolIds.add(tc.id);
        merged.toolCalls.push(tc);
        if (tc.name === "Agent") merged.agentDispatchByToolId.set(tc.id, tc);
      }
      for (const am of cached.agentMessages) {
        const k = `${am.from}:${am.ts}`;
        if (seenMsgKeys.has(k)) continue;
        seenMsgKeys.add(k);
        merged.agentMessages.push(am);
      }
    }
    merged.toolCalls.sort((a, b) => a.startMs - b.startMs);
    merged.agentMessages.sort((a, b) => a.ts - b.ts);
    return merged;
  };

  const runs: RunSummary[] = [];
  const allReviewers: ReviewerRecord[] = [];
  const allAdvisorCalls: AdvisorCallRecord[] = [];
  const allFrictions: FrictionEvent[] = [];
  const parsedLedgers = ledgerFiles.map((p) => ({ path: p, ledger: parseLedger(p) }));
  const ledgerOwnerAdvisorIds = new Set(
    parsedLedgers.map((x) => x.ledger.advisorId).filter((x): x is string => Boolean(x)),
  );
  const countedAdvisorIds = new Set<string>();
  const claimedAdvisorToolUseIds = new Set<string>();

  for (const { path: ledgerPath, ledger } of parsedLedgers) {
    if (ledger.status === "running" && !values["include-running"] && !values.ledger) {
      continue;
    }

    // Locate controller session via advisor or first unit
    let sessionRef: { project: string; session: string } | null = null;
    if (ledger.advisorId && agentIndex.has(ledger.advisorId)) {
      const a = agentIndex.get(ledger.advisorId)!;
      sessionRef = { project: a.project, session: a.session };
    } else {
      for (const u of ledger.units) {
        for (const aid of u.agentIds) {
          const hit = agentIndex.get(aid);
          if (hit) {
            sessionRef = { project: hit.project, session: hit.session };
            break;
          }
        }
        if (sessionRef) break;
      }
    }
    if (!sessionRef) continue;
    const ctrl = getMergedController(sessionRef.project, sessionRef.session, basename(ledgerPath));
    if (!ctrl) continue;

    const repo = ledger.units.find((u) => u.prRepo)?.prRepo ?? sessionRef.project;

    // Pre-fetch GitHub PR data if --gh
    const ghByUnit = new Map<string, GhPrData>();
    if (values.gh) {
      const toFetch = ledger.units.filter((u) => u.prRepo && u.prNumber);
      // Fetch in bounded batches of 8
      for (let i = 0; i < toFetch.length; i += 8) {
        const batch = toFetch.slice(i, i + 8);
        const results = await Promise.all(batch.map((u) => fetchGhPr(u.prRepo!, u.prNumber!)));
        for (let k = 0; k < batch.length; k++) {
          if (results[k]) ghByUnit.set(batch[k]!.unitNum, results[k]!);
        }
      }
    }

    // Find all merge-pr.ts calls for this ledger in controller.
    // Controllers often bind `L=~/.claude/plans/<ledger>` in the same or an earlier command,
    // so match either the ledger filename, a unit worktree/PR belonging to this ledger, or
    // (when the controller only ran one autopilot ledger) any merge-pr.ts call.
    const ledgerFileName = basename(ledgerPath);
    const runUnitAgentIds = new Set(ledger.units.flatMap((u) => u.agentIds));
    const runPrNums = new Set(ledger.units.map((u) => u.prNumber).filter((x): x is number => x !== null));
    // Estimate run time window from advisor/unit timestamps for disambiguating multi-run sessions
    const runProbeTs: number[] = [];
    for (const u of ledger.units) {
      for (const aid of u.agentIds) {
        const ae = agentIndex.get(aid);
        const dc = ae?.meta.toolUseId ? ctrl.agentDispatchByToolId.get(ae.meta.toolUseId) : undefined;
        if (dc) runProbeTs.push(dc.startMs);
      }
    }
    const runApproxStart = runProbeTs.length ? Math.min(...runProbeTs) - 10 * 60 * 1000 : 0;
    const distinctLedgersInCtrl = new Set(
      ctrl.toolCalls
        .filter((tc) => tc.name === "Bash")
        .flatMap((tc) => [...String(tc.input.command ?? "").matchAll(/20\d{6}T\d{4}-[a-z0-9-]+\.autopilot\.md/g)].map((m) => m[0])),
    );
    const singleLedgerSession = distinctLedgersInCtrl.size <= 1;

    const mergeCallsByUnit = new Map<string, { startMs: number; endMs: number; exitCode: number | null; summary: string }[]>();
    const allRunMergeSpans: { unitNum: string; startMs: number; endMs: number }[] = [];
    // Parse durable sibling sidecar (<ledger>.merge-events.jsonl) when written by parallel merge-pr.ts
    type SidecarMergeEvent = { ts: number; unit: string; pr: number; event: string; detail?: string };
    const sidecarPath = `${ledgerPath}.merge-events.jsonl`;
    const sidecarByUnit = new Map<string, SidecarMergeEvent[]>();
    const sidecarLockSpans: { unitNum: string; startMs: number; endMs: number }[] = [];
    if (existsSync(sidecarPath)) {
      const openLockByUnit = new Map<string, number>();
      for (const rawLine of readFileSync(sidecarPath, "utf8").split("\n")) {
        if (!rawLine.trim()) continue;
        try {
          const ev = JSON.parse(rawLine) as SidecarMergeEvent;
          if (!ev || typeof ev.ts !== "number" || !ev.unit || !ev.event) continue;
          const list = sidecarByUnit.get(ev.unit) ?? [];
          list.push(ev);
          sidecarByUnit.set(ev.unit, list);
          if (ev.event === "lock_acquired") {
            openLockByUnit.set(ev.unit, ev.ts);
          } else if (ev.event === "lock_released") {
            const start = openLockByUnit.get(ev.unit);
            if (start !== undefined && ev.ts >= start) {
              sidecarLockSpans.push({ unitNum: ev.unit, startMs: start, endMs: ev.ts });
            }
            openLockByUnit.delete(ev.unit);
          }
        } catch {
          // Ignore partial trailing JSONL line from a killed process.
        }
      }
    }
    let cleanupMs = 0;

    for (const tc of ctrl.toolCalls) {
      if (tc.name !== "Bash") continue;
      const cmd = String(tc.input.command ?? "");
      if (cmd.includes("merge-pr.ts") && !cmd.includes("--wait-only")) {
        const matchesLedger =
          cmd.includes(ledgerFileName) ||
          [...runUnitAgentIds].some((aid) => cmd.includes(aid)) ||
          (singleLedgerSession && tc.startMs >= runApproxStart) ||
          (!singleLedgerSession &&
            !cmd.match(/20\d{6}T\d{4}-[a-z0-9-]+\.autopilot\.md/) &&
            [...runPrNums].some((pn) => String(tc.input.description ?? "").includes(`#${pn}`)));
        if (!matchesLedger) continue;
        const um = cmd.match(/--unit\s+['"]?(\d+)['"]?/);
        if (!um) continue;
        const unitNum = um[1]!;
        const endMs = tc.notifMs ?? tc.resultMs ?? tc.startMs;
        let exitCode: number | null = null;
        if (tc.notifStatus === "completed") exitCode = 0;
        else if (tc.notifSummary) {
          const em = tc.notifSummary.match(/exit code (\d+)/);
          if (em) exitCode = Number(em[1]);
        } else if (!tc.isError && tc.resultMs) {
          exitCode = 0;
        }
        const rec = { startMs: tc.startMs, endMs, exitCode, summary: tc.notifSummary ?? tc.resultText.slice(0, 120) };
        const list = mergeCallsByUnit.get(unitNum) ?? [];
        list.push(rec);
        mergeCallsByUnit.set(unitNum, list);
        allRunMergeSpans.push({ unitNum, startMs: tc.startMs, endMs });

        if (exitCode !== null && exitCode !== 0) {
          allFrictions.push({
            runName: ledger.runName,
            unitKey: `${ledger.runName}#u${unitNum}`,
            category: "merge_pr_non_done",
            durationMs: endMs - tc.startMs,
            detail: `exit=${exitCode} ${rec.summary.slice(0, 80)}`,
          });
        }
      } else if (
        (cmd.includes("remove-clean-worktrees.ts") || cmd.includes("remove-run-cache.ts")) &&
        (cmd.includes(ledger.runName) || cmd.includes(ledgerFileName) || (singleLedgerSession && tc.startMs >= runApproxStart))
      ) {
        const endMs = tc.notifMs ?? tc.resultMs ?? tc.startMs;
        cleanupMs += Math.max(0, endMs - tc.startMs);
      }
    }

    // Track Advisor consultations from controller SendMessage -> advisor handback
    const advisorCallsByUnit = new Map<string, AdvisorCallRecord[]>();
    const advisorTokens = emptyTokens();
    if (ledger.advisorId && agentIndex.has(ledger.advisorId) && !countedAdvisorIds.has(ledger.advisorId)) {
      countedAdvisorIds.add(ledger.advisorId);
      const advEntry = agentIndex.get(ledger.advisorId)!;
      const advLines = parseJsonl(advEntry.jsonl);
      addTokens(advisorTokens, extractTokens(advLines).tokens);
    }

    // Find all SendMessage calls to advisor (including respawned or stateless advisors).
    // A newer run's contract prompt can cite an older ledger for context, so when a prompt names
    // multiple ledgers, only the latest ledger name (or explicit Ledger: path) owns the call.
    const runTsPrefix = ledger.runName.match(/^(\d{8}T\d{4})/)?.[1] ?? "";
    const runHash6 = createHash("sha256").update(ledger.runName).digest("hex").slice(0, 6);
    const fileHash6 = createHash("sha256").update(ledgerFileName).digest("hex").slice(0, 6);
    const sameTsOtherLedgerInCtrl = runTsPrefix !== "" && [...distinctLedgersInCtrl].some(
      (f) => f !== ledgerFileName && f.startsWith(`${runTsPrefix}-`),
    );
    const promptBelongsToRun = (prompt: string): boolean => {
      const explicitLedger = prompt.match(/^\s*Ledger:\s*\S*?(20\d{6}T\d{4}-[a-z0-9-]+)\.autopilot\.md/im)?.[1];
      if (explicitLedger) return explicitLedger === ledger.runName;
      const mentionedLedgers = [...new Set(
        [...prompt.matchAll(/\b(20\d{6}T\d{4}-[a-z0-9-]+)\.autopilot\.md\b/g)].map((m) => m[1]!),
      )].sort();
      if (mentionedLedgers.length > 0) {
        return mentionedLedgers[mentionedLedgers.length - 1] === ledger.runName;
      }
      if (prompt.includes(ledger.runName)) return true;
      if (runTsPrefix) {
        if (
          prompt.includes(`autopilot-${runTsPrefix}-${runHash6}-u`) ||
          prompt.includes(`autopilot-${runTsPrefix}-${fileHash6}-u`)
        ) {
          return true;
        }
        // Legacy Scratch paths without a slug hash belong to this ledger unless another ledger
        // in the same controller session started in the exact same minute without repo/PR disambiguation.
        if (
          prompt.includes(`autopilot-${runTsPrefix}-u`) &&
          (!sameTsOtherLedgerInCtrl ||
            prompt.includes(repo) ||
            [...runPrNums].some((pn) => prompt.includes(`/pull/${pn}`)))
        ) {
          return true;
        }
      }
      return false;
    };

    const advisorIds = new Set<string>();
    if (ledger.advisorId) advisorIds.add(ledger.advisorId);
    for (const tc of ctrl.toolCalls) {
      if (tc.name === "Agent" && tc.input.subagent_type === "autopilot-advisor") {
        const prompt = String(tc.input.prompt ?? "");
        if (promptBelongsToRun(prompt)) {
          for (const entry of agentIndex.values()) {
            if (entry.meta.toolUseId === tc.id) {
              if (entry.agentId !== ledger.advisorId && ledgerOwnerAdvisorIds.has(entry.agentId)) {
                continue;
              }
              advisorIds.add(entry.agentId);
              if (!countedAdvisorIds.has(entry.agentId)) {
                countedAdvisorIds.add(entry.agentId);
                addTokens(advisorTokens, extractTokens(parseJsonl(entry.jsonl)).tokens);
              }
            }
          }
        }
      }
    }

    const advMsgsFromCtrl = ctrl.toolCalls
      .filter((tc) => tc.name === "SendMessage" && advisorIds.has(String(tc.input.to ?? tc.input.recipient ?? "")))
      .sort((a, b) => a.startMs - b.startMs);
    const advReplies = ctrl.agentMessages
      .filter((m) => advisorIds.has(m.from))
      .sort((a, b) => a.ts - b.ts);

    const closingCountByUnit = new Map<string, number>();
    const classifyAdv = (msg: string): { unitNum: string | null; kind: AdvisorCallRecord["kind"] } => {
      const unitMatch = msg.match(/\bUnit\s+#?(\d+)\b/i) ?? msg.match(/-u(\d+)\b/);
      let unitNum = unitMatch ? unitMatch[1]! : null;
      let kind: AdvisorCallRecord["kind"] = "other";
      const header = msg.match(/^\s*Consultation:\s*([^\n.]+)/i)?.[1] ?? "";
      if (/^Final\s+check\b/i.test(header) || (!header && /\bFinal\s+check\b/i.test(msg))) {
        kind = "final";
        unitNum = null;
      } else if (/^Contract\b/i.test(header) || (!header && /\bContract\b/i.test(msg) && !/Closing\s+check|pre-review/i.test(msg))) {
        kind = "contract";
        unitNum = null;
      } else if (/^Question\b/i.test(header) || (!header && /\bQUESTION\b/.test(msg) && !/Closing\s+check/i.test(msg))) {
        kind = "question";
      } else if (/^Failure\b|BLOCKED/i.test(header) || (!header && /\b(?:BLOCKED|Failure)\b/.test(msg) && !/Closing\s+check/i.test(msg))) {
        kind = "failure";
      } else if (/Closing\s+check|pre-review|CHECK\b/i.test(header || msg)) {
        const prevCount = unitNum ? (closingCountByUnit.get(unitNum) ?? 0) : 0;
        kind = prevCount === 0 ? "closing_1" : "closing_2";
        if (unitNum) closingCountByUnit.set(unitNum, prevCount + 1);
      }
      return { unitNum, kind };
    };

    // Track stateless fresh Agent(autopilot-advisor) consultations directly
    for (const tc of ctrl.toolCalls) {
      if (tc.name !== "Agent" || tc.input.subagent_type !== "autopilot-advisor") continue;
      if (claimedAdvisorToolUseIds.has(tc.id)) continue;
      const prompt = String(tc.input.prompt ?? "");
      if (!promptBelongsToRun(prompt)) continue;
      const entry = [...agentIndex.values()].find((e) => e.meta.toolUseId === tc.id);
      if (entry && entry.agentId === ledger.advisorId && advMsgsFromCtrl.length > 0) continue;
      const { unitNum, kind } = classifyAdv(prompt);
      if (kind === "other") continue;
      claimedAdvisorToolUseIds.add(tc.id);
      const endMs = tc.notifMs ?? tc.resultMs ?? tc.startMs;
      let replyText = tc.notifResult ?? tc.resultText ?? tc.notifSummary ?? "";
      if (!/\b(VERDICT:\s*\S+|ANSWER:|PARK:)/i.test(replyText) && entry) {
        for (const al of parseJsonl(entry.jsonl)) {
          if (al.type === "assistant" && Array.isArray(al.message?.content)) {
            for (const ab of al.message.content as ContentBlock[]) {
              if (ab.type === "tool_use" && ab.name === "SubagentHandback" && ab.input?.message) {
                replyText = String(ab.input.message);
              }
            }
          }
        }
      }
      const verdictMatch = replyText.match(/\b(VERDICT:\s*\S+|ANSWER:|PARK:)/i);
      const rec: AdvisorCallRecord = {
        runName: ledger.runName,
        unitNum,
        kind,
        startMs: tc.startMs,
        endMs: Math.max(tc.startMs, endMs),
        durationMs: Math.max(0, endMs - tc.startMs),
        verdict: verdictMatch ? verdictMatch[1]!.replace(/\s+/g, " ").toUpperCase() : "OTHER",
      };
      allAdvisorCalls.push(rec);
      if (unitNum) {
        const list = advisorCallsByUnit.get(unitNum) ?? [];
        list.push(rec);
        advisorCallsByUnit.set(unitNum, list);
      }
    }

    // Legacy persistent advisor: bound each SendMessage reply strictly before the next SendMessage
    // so an out-of-sync cursor never pairs a call with a later unit's reply across review/CI wait.
    for (let i = 0; i < advMsgsFromCtrl.length; i++) {
      const call = advMsgsFromCtrl[i]!;
      const msg = String(call.input.message ?? "");
      if (ledger.advisorId && String(call.input.to ?? call.input.recipient) !== ledger.advisorId && !msg.includes(ledger.runName)) {
        continue;
      }
      const nextCallStart = advMsgsFromCtrl[i + 1]?.startMs ?? Infinity;
      const upper = Math.min(nextCallStart, call.startMs + 10 * 60 * 1000);
      const reply = advReplies.find((r) => r.ts >= call.startMs && r.ts <= upper);
      if (!reply) continue;

      const { unitNum, kind } = classifyAdv(msg);
      const verdictMatch = reply.text.match(/\b(VERDICT:\s*\S+|ANSWER:|PARK:)/i);
      const verdict = verdictMatch ? verdictMatch[1]!.replace(/\s+/g, " ").toUpperCase() : "OTHER";

      const rec: AdvisorCallRecord = {
        runName: ledger.runName,
        unitNum,
        kind,
        startMs: call.startMs,
        endMs: reply.ts,
        durationMs: reply.ts - call.startMs,
        verdict,
      };
      allAdvisorCalls.push(rec);
      if (unitNum) {
        const list = advisorCallsByUnit.get(unitNum) ?? [];
        list.push(rec);
        advisorCallsByUnit.set(unitNum, list);
      }
    }

    // Analyze each unit
    const unitMetricsList: UnitMetrics[] = [];
    const unitActiveWorkSpans: [number, number][] = [];
    for (const lu of ledger.units) {
      const agentEntries = lu.agentIds
        .map((id) => agentIndex.get(id))
        .filter((x): x is AgentIndexEntry => Boolean(x));
      if (agentEntries.length === 0) continue;

      const unitKey = `${ledger.runName}#u${lu.unitNum}`;
      const gh = ghByUnit.get(lu.unitNum) ?? null;

      // Determine dispatch timestamp from controller Agent call for primary agent
      const primaryAgent = agentEntries[0]!;
      const dispatchCall = primaryAgent.meta.toolUseId
        ? ctrl.agentDispatchByToolId.get(primaryAgent.meta.toolUseId)
        : undefined;

      // Parse all agent JSONLs for this unit (handles resumed / re-dispatched agents)
      const parsedAgents = agentEntries.map((ae) => {
        const parsed = parseUnitEvents(ae.jsonl);
        const tok = extractTokens(parsed.lines);
        return { entry: ae, ...parsed, ...tok };
      });
      parsedAgents.sort((a, b) => (a.firstTs ?? Infinity) - (b.firstTs ?? Infinity));

      const allUnitEvents = parsedAgents.flatMap((a) => a.events).sort((a, b) => a.ts - b.ts);
      const firstUnitEventMs = parsedAgents[0]?.firstTs ?? null;
      const dispatchMs = dispatchCall?.startMs ?? firstUnitEventMs ?? 0;
      if (dispatchMs === 0) continue;

      const unitTokens = emptyTokens();
      for (const pa of parsedAgents) addTokens(unitTokens, pa.tokens);

      // Model determination
      let model: UnitMetrics["model"] = "unknown";
      if (lu.modelCol.includes("sonnet") || primaryAgent.meta.model?.includes("sonnet")) model = "sonnet";
      else if (lu.modelCol.includes("opus") || primaryAgent.meta.model?.includes("opus")) model = "opus";
      else if (parsedAgents[0]?.model.includes("sonnet")) model = "sonnet";
      else if (parsedAgents[0]?.model.includes("opus")) model = "opus";

      // Collect all depth-2 reviewers spawned by any agent of this unit
      const reviewerEntries: AgentIndexEntry[] = [];
      for (const ae of agentEntries) {
        const kids = childrenByParent.get(ae.agentId) ?? [];
        for (const k of kids) {
          if (["code-reviewer", "security-auditor", "breaker-reviewer"].includes(k.meta.agentType ?? "")) {
            reviewerEntries.push(k);
          }
        }
      }

      const reviewerTokens = emptyTokens();
      const reviewerSpans: { startMs: number; endMs: number; type: string; verdict: string }[] = [];
      let breakerCount = 0;
      let securityCount = 0;
      let reviewRecheckCount = 0;

      // Sort reviewer entries by start time
      const revParsed = reviewerEntries
        .map((re) => {
          const lines = parseJsonl(re.jsonl);
          let s: number | null = null;
          let e: number | null = null;
          for (const l of lines) {
            const t = parseTs(l.timestamp);
            if (t === null) continue;
            if (l.type === "user" || l.type === "assistant") {
              if (s === null) s = t;
              e = t;
            }
          }
          // Find parent Agent tool_use start if available
          const parentCall = allUnitEvents.find((ev) => ev.kind === "tool_call" && ev.toolId === re.meta.toolUseId);
          const startMs = parentCall?.ts ?? s ?? 0;
          const endMs = e ?? startMs;
          const verdict = classifyReviewerVerdict(lines);
          const tok = extractTokens(lines);
          return { re, startMs, endMs, verdict, tok };
        })
        .filter((x) => x.startMs > 0)
        .sort((a, b) => a.startMs - b.startMs);

      // Controller -> unit SendMessage events (needed before reviewer classification so wrapped
      // coordinator messages do not hide FINDINGS/ITERATE rework between code-reviewer calls).
      const unitAgentIdSet = new Set(lu.agentIds);
      const ctrlMsgsToUnit = ctrl.toolCalls
        .filter((tc) => tc.name === "SendMessage" && unitAgentIdSet.has(String(tc.input.to ?? tc.input.recipient ?? "")))
        .map((tc) => ({
          ts: tc.startMs,
          text: String(tc.input.message ?? "").trim(),
        }))
        .sort((a, b) => a.ts - b.ts);

      let prevCodeReviewerEndMs: number | null = null;
      for (const rp of revParsed) {
        addTokens(reviewerTokens, rp.tok.tokens);
        const rtype = rp.re.meta.agentType ?? "code-reviewer";
        if (rtype === "breaker-reviewer") breakerCount++;
        if (rtype === "security-auditor") securityCount++;
        let recheckKind: "fix_recheck" | "post_rework_full_review" | undefined;
        if (rtype === "code-reviewer" && prevCodeReviewerEndMs !== null) {
          const reworkBetween = ctrlMsgsToUnit.some(
            (m) =>
              m.ts > prevCodeReviewerEndMs! &&
              m.ts < rp.startMs &&
              /\b(?:FINDINGS|ITERATE|HYPOTHESIS)\b/.test(m.text),
          );
          recheckKind = reworkBetween ? "post_rework_full_review" : "fix_recheck";
        } else if (/re-?check|check review fix|verify fix/i.test(rp.re.meta.description ?? "")) {
          recheckKind = "fix_recheck";
        } else if (/re-?review|after findings|after iterate/i.test(rp.re.meta.description ?? "")) {
          recheckKind = "post_rework_full_review";
        }
        const isRecheck = recheckKind !== undefined;
        if (rtype === "code-reviewer") prevCodeReviewerEndMs = rp.endMs;
        if (isRecheck) reviewRecheckCount++;

        // Check if unit edited repo code within 10 minutes after this reviewer ended (before next PR/handback)
        const editedAfter = allUnitEvents.some(
          (ev) => ev.ts > rp.endMs && ev.ts < rp.endMs + 15 * 60 * 1000 && isRepoEditEvent(ev),
        );

        reviewerSpans.push({ startMs: rp.startMs, endMs: rp.endMs, type: rtype, verdict: rp.verdict });
        allReviewers.push({
          agentId: rp.re.agentId,
          parentUnitKey: unitKey,
          runName: ledger.runName,
          agentType: rtype,
          description: rp.re.meta.description ?? "",
          startMs: rp.startMs,
          endMs: rp.endMs,
          durationMs: Math.max(0, rp.endMs - rp.startMs),
          verdict: rp.verdict,
          triggeredCodeEditAfter: editedAfter,
          isRecheck,
          recheckKind,
          tokens: rp.tok.tokens,
          model: rp.tok.model,
        });

        if (isRecheck) {
          allFrictions.push({
            runName: ledger.runName,
            unitKey,
            category: "review_recheck",
            durationMs: Math.max(0, rp.endMs - rp.startMs),
            detail: `${rtype}: ${rp.re.meta.description ?? ""}`,
          });
        }
      }

      // Detect friction events inside unit JSONL
      for (const ev of allUnitEvents) {
        if (ev.kind === "tool_result" && ev.isError && ev.text) {
          const t = ev.text;
          if (/worktree isolation|disallowed|refus.*git|github.*expansion/i.test(t)) {
            allFrictions.push({ runName: ledger.runName, unitKey, category: "worktree_isolation_refusal", durationMs: 0, detail: t.slice(0, 100) });
          } else if (
            /PreToolUse(?::\w+)?\s+hook error|\[write-policy\]|\[reviewer-dispatch-policy\]|Permission for this command was denied|Permission to use \w+|hook denied|classifier.*denied|auto mode.*blocked|blocked by.*hook/i.test(t)
          ) {
            allFrictions.push({ runName: ledger.runName, unitKey, category: "classifier_or_hook_denial", durationMs: 0, detail: t.slice(0, 100) });
          } else {
            allFrictions.push({ runName: ledger.runName, unitKey, category: "bash_error", durationMs: 0, detail: t.slice(0, 100) });
          }
        } else if (ev.kind === "tool_call" && ev.toolName === "Bash") {
          const cmd = String(ev.input?.command ?? "");
          if (/git\s+-C\s+\S+\s+worktree\s+add\b/.test(cmd)) {
            allFrictions.push({ runName: ledger.runName, unitKey, category: "worktree_recreated", durationMs: 0, detail: cmd.slice(0, 90) });
          }
        }
      }

      // Collect unit -> controller handbacks (from controller agentMessages OR unit SubagentHandback tool calls)
      const handbacks = allUnitEvents
        .filter((ev) => ev.kind === "handback")
        .map((ev) => ({ ts: ev.ts, text: ev.text ?? "" }))
        .sort((a, b) => a.ts - b.ts);

      const unitMergeCalls = (mergeCallsByUnit.get(lu.unitNum) ?? []).sort((a, b) => a.startMs - b.startMs);
      const unitAdvisorCalls = (advisorCallsByUnit.get(lu.unitNum) ?? []).sort((a, b) => a.startMs - b.startMs);

      const mergedAtMs = gh?.mergedAt ? parseTs(gh.mergedAt) : null;
      const lastMergeEnd = unitMergeCalls.length ? unitMergeCalls[unitMergeCalls.length - 1]!.endMs : null;
      const lastHandbackMs = handbacks.length ? handbacks[handbacks.length - 1]!.ts : parsedAgents[parsedAgents.length - 1]?.lastTs ?? dispatchMs;
      const doneMs = Math.max(lastMergeEnd ?? 0, mergedAtMs ?? 0, lastHandbackMs);
      if (doneMs <= dispatchMs) continue;

      // ---- Build exhaustive phase intervals over [dispatchMs, doneMs] ----
      const intervals: Interval[] = [];

      // 1. Spawn overhead
      if (firstUnitEventMs && firstUnitEventMs > dispatchMs) {
        intervals.push({ start: dispatchMs, end: firstUnitEventMs, phase: "spawn" });
      }

      // Identify first "DONE" handback (end of initial unit pass) vs QUESTION / pre-review CHECK handbacks
      const firstDoneHandback = handbacks.find((h) => !/\b(?:QUESTION|CHECK)\b/.test(h.text)) ?? handbacks[0] ?? null;
      const initialEndMs = firstDoneHandback?.ts ?? lastHandbackMs;
      const initialStartMs = firstUnitEventMs ?? dispatchMs;

      // Inside initial pass [initialStartMs, initialEndMs]:
      const initialEvents = allUnitEvents.filter((e) => e.ts >= initialStartMs && e.ts <= initialEndMs);
      const firstEditEv = initialEvents.find(isRepoEditEvent);
      const firstReviewEv = initialEvents.find(isReviewerCall);
      const firstWatchEv = initialEvents.find(isWatchPrCall);
      const firstPrCreateEv = initialEvents.find(
        (e) =>
          e.kind === "tool_call" &&
          e.toolName === "Bash" &&
          /\b(?:gh\s+pr\s+create|gh\s+stack\s+submit)\b/.test(String(e.input?.command ?? "")),
      );

      // Track pre-edit build duration inside setup_understand
      let preEditBuildMs = 0;
      const preEditCutoff = firstEditEv?.ts ?? firstReviewEv?.ts ?? initialEndMs;
      for (let i = 0; i < initialEvents.length; i++) {
        const ev = initialEvents[i]!;
        if (ev.ts >= preEditCutoff) break;
        if (ev.kind === "tool_call" && ev.toolName === "Bash" && isPreEditBuildCmd(String(ev.input?.command ?? ""))) {
          const res = initialEvents.find((x) => x.ts >= ev.ts && x.kind === "tool_result" && x.toolId === ev.toolId);
          if (res) preEditBuildMs += res.ts - ev.ts;
        }
      }

      // Base initial flow: setup_understand -> implement_verify -> review -> pr_create -> ci_wait -> report_handback
      const editStart = firstEditEv?.ts ?? firstReviewEv?.ts ?? firstPrCreateEv?.ts ?? firstWatchEv?.ts ?? initialEndMs;
      const reviewStart = firstReviewEv?.ts ?? firstPrCreateEv?.ts ?? firstWatchEv?.ts ?? initialEndMs;

      if (editStart > initialStartMs) {
        intervals.push({ start: initialStartMs, end: editStart, phase: "setup_understand" });
      }
      if (reviewStart > editStart) {
        intervals.push({ start: editStart, end: reviewStart, phase: "implement_verify" });
      }

      // Initial review window: from firstReviewEv to last reviewer end before firstPrCreate/firstWatch
      const shipStartAnchor = firstPrCreateEv?.ts ?? firstWatchEv?.ts ?? initialEndMs;
      const initialRevSpans = reviewerSpans.filter((r) => r.startMs >= initialStartMs && r.startMs < shipStartAnchor);
      let reviewEnd = reviewStart;
      if (initialRevSpans.length > 0) {
        const lastInitRevEnd = Math.max(...initialRevSpans.map((r) => r.endMs));
        reviewEnd = Math.min(shipStartAnchor, Math.max(reviewStart, lastInitRevEnd));
        // Between first review start and last review end: default to review_fix, override with review_wait during actual reviewer runs
        if (reviewEnd > reviewStart) {
          intervals.push({ start: reviewStart, end: reviewEnd, phase: "review_fix" });
        }
        // Check if there was a commit/pr_create gap after last reviewer end:
        // Wait: if the unit edited code AFTER last reviewer and before PR create, that's review_fix; otherwise pr_create
        if (shipStartAnchor > reviewEnd) {
          const postRevEdit = initialEvents.find((e) => e.ts > reviewEnd && e.ts < shipStartAnchor && isRepoEditEvent(e));
          if (postRevEdit) {
            intervals.push({ start: reviewEnd, end: shipStartAnchor, phase: "review_fix" });
          } else {
            intervals.push({ start: reviewEnd, end: shipStartAnchor, phase: "pr_create" });
          }
        }
        for (const r of initialRevSpans) {
          intervals.push({ start: r.startMs, end: Math.min(r.endMs, shipStartAnchor), phase: "review_wait" });
        }
      } else if (shipStartAnchor > reviewStart) {
        intervals.push({ start: reviewStart, end: shipStartAnchor, phase: "pr_create" });
      }

      // Ship & CI window [shipStartAnchor, initialEndMs]
      const initialWatches = initialEvents.filter(isWatchPrCall);
      let watchPrCount = 0;
      let watchPrTotalMs = 0;
      const allWatches = allUnitEvents.filter(isWatchPrCall);
      for (const w of allWatches) {
        watchPrCount++;
        const isBg = Boolean(w.input?.run_in_background);
        const wIdx = allUnitEvents.indexOf(w);
        let wEnd = w.ts;
        for (let j = wIdx + 1; j < allUnitEvents.length; j++) {
          const ej = allUnitEvents[j]!;
          if (isBg && ej.kind === "bg_notif" && (!w.toolId || ej.text?.includes(w.toolId) || ej.text?.includes("watch-pr"))) {
            wEnd = ej.ts;
            if (ej.text && /failed|exit code [12]/i.test(ej.text)) {
              allFrictions.push({ runName: ledger.runName, unitKey, category: "watch_pr_non_pass", durationMs: wEnd - w.ts, detail: ej.text.slice(0, 90) });
            }
            break;
          }
          if (!isBg && ej.kind === "tool_result" && ej.toolId === w.toolId) {
            wEnd = ej.ts;
            if (ej.text && !ej.text.trim().startsWith("pass")) {
              allFrictions.push({ runName: ledger.runName, unitKey, category: "watch_pr_non_pass", durationMs: wEnd - w.ts, detail: ej.text.slice(0, 90) });
            }
            break;
          }
          if (ej.kind === "handback") {
            wEnd = ej.ts;
            break;
          }
        }
        if (wEnd > w.ts) watchPrTotalMs += wEnd - w.ts;
      }

      if (initialWatches.length > 0) {
        const firstW = initialWatches[0]!;
        if (firstW.ts > shipStartAnchor) {
          intervals.push({ start: shipStartAnchor, end: firstW.ts, phase: "pr_create" });
        }
        let lastWEnd = firstW.ts;
        for (let wi = 0; wi < initialWatches.length; wi++) {
          const w = initialWatches[wi]!;
          if (wi > 0 && w.ts > lastWEnd) {
            intervals.push({ start: lastWEnd, end: w.ts, phase: "ci_fix" });
          }
          const isBg = Boolean(w.input?.run_in_background);
          const wIdx = initialEvents.indexOf(w);
          let wEnd = initialEndMs;
          for (let j = wIdx + 1; j < initialEvents.length; j++) {
            const ej = initialEvents[j]!;
            if (isBg && ej.kind === "bg_notif" && (!w.toolId || ej.text?.includes(w.toolId) || ej.text?.includes("watch-pr"))) {
              wEnd = ej.ts;
              break;
            }
            if (!isBg && ej.kind === "tool_result" && ej.toolId === w.toolId) {
              wEnd = ej.ts;
              break;
            }
          }
          intervals.push({ start: w.ts, end: wEnd, phase: "ci_wait" });
          lastWEnd = wEnd;
        }
        if (initialEndMs > lastWEnd) {
          intervals.push({ start: lastWEnd, end: initialEndMs, phase: "report_handback" });
        }
      } else if (initialEndMs > shipStartAnchor) {
        intervals.push({ start: shipStartAnchor, end: initialEndMs, phase: "pr_create" });
      }

      // QUESTION -> ANSWER and pre-review CHECK -> CLEAR/FINDINGS pauses inside initial pass
      let questionCount = 0;
      for (const hb of handbacks) {
        if (/\bQUESTION\b/.test(hb.text)) {
          questionCount++;
          const ans = ctrlMsgsToUnit.find((m) => m.ts > hb.ts && /^(?:ANSWER|PARK)\b/.test(m.text));
          if (ans) {
            intervals.push({ start: hb.ts, end: ans.ts, phase: "question_pause" });
          }
        } else if (/\bCHECK\b/.test(hb.text)) {
          const reply = ctrlMsgsToUnit.find((m) => m.ts > hb.ts && /^(?:CLEAR|FINDINGS)\b/.test(m.text));
          if (reply) {
            intervals.push({ start: hb.ts, end: reply.ts, phase: "goal_check_pause" });
          }
        }
      }

      // Post-initial lifecycle: [initialEndMs, doneMs]
      // Mark Advisor Closing checks, FINDINGS rework, ITERATE rework, merge-pr calls, merge queue waits, controller overhead
      let findingsCount = 0;
      let iterateCount = 0;
      const findingsInner = { workMs: 0, reviewMs: 0, ciMs: 0 };
      const iterateInner = { workMs: 0, reviewMs: 0, ciMs: 0 };

      // Post-PR Closing checks only; pre-review CHECK pauses are already recorded as goal_check_pause
      // inside [dispatchMs, initialEndMs] and must not overwrite review_wait or ci_wait.
      for (const ac of unitAdvisorCalls) {
        if ((ac.kind === "closing_1" || ac.kind === "closing_2") && ac.startMs >= initialEndMs) {
          intervals.push({ start: ac.startMs, end: ac.endMs, phase: "advisor_closing" });
        }
      }

      // FINDINGS and ITERATE rounds via SendMessage
      for (const msg of ctrlMsgsToUnit) {
        if (/^FINDINGS\b/.test(msg.text)) {
          findingsCount++;
          const nextHb = handbacks.find((h) => h.ts > msg.ts);
          const end = nextHb?.ts ?? doneMs;
          intervals.push({ start: msg.ts, end, phase: "findings_rework" });
          const inner = sliceInnerBreakdown(allUnitEvents, msg.ts, end, reviewerSpans);
          findingsInner.workMs += inner.workMs;
          findingsInner.reviewMs += inner.reviewMs;
          findingsInner.ciMs += inner.ciMs;
          allFrictions.push({
            runName: ledger.runName,
            unitKey,
            category: "findings_rework",
            durationMs: end - msg.ts,
            detail: msg.text.slice(0, 90),
          });
        } else if (/^ITERATE\b/.test(msg.text)) {
          iterateCount++;
          const nextHb = handbacks.find((h) => h.ts > msg.ts);
          const end = nextHb?.ts ?? doneMs;
          intervals.push({ start: msg.ts, end, phase: "iterate_rework" });
          const inner = sliceInnerBreakdown(allUnitEvents, msg.ts, end, reviewerSpans);
          iterateInner.workMs += inner.workMs;
          iterateInner.reviewMs += inner.reviewMs;
          iterateInner.ciMs += inner.ciMs;
          allFrictions.push({
            runName: ledger.runName,
            unitKey,
            category: "iterate_rework",
            durationMs: end - msg.ts,
            detail: msg.text.slice(0, 90),
          });
        }
      }

      // Also check re-dispatched agents (e.g. fresh agent dispatched with ITERATE or Resume)
      for (let ai = 1; ai < parsedAgents.length; ai++) {
        const pa = parsedAgents[ai]!;
        const firstPrompt = pa.events.find((e) => e.kind === "user_prompt")?.text ?? "";
        const s = pa.firstTs ?? 0;
        const e = pa.lastTs ?? s;
        if (s > initialEndMs && e > s) {
          if (/\bITERATE\b/.test(firstPrompt)) {
            iterateCount++;
            intervals.push({ start: s, end: e, phase: "iterate_rework" });
            const inner = sliceInnerBreakdown(pa.events, s, e, reviewerSpans);
            iterateInner.workMs += inner.workMs;
            iterateInner.reviewMs += inner.reviewMs;
            iterateInner.ciMs += inner.ciMs;
          } else {
            intervals.push({ start: s, end: e, phase: "implement_verify" });
          }
        }
      }

      // Merge-pr phases: prefer durable sidecar (<ledger>.merge-events.jsonl) to separate
      // unlocked parallel CI wait from lock queuing and actual merge lock hold; fall back
      // to legacy merge_pre_merge / merge_post_wait for older runs without a sidecar.
      const unitSidecar = (sidecarByUnit.get(lu.unitNum) ?? []).sort((a, b) => a.ts - b.ts);
      if (unitSidecar.length > 0) {
        let ciStart: number | null = null;
        let lockWaitStart: number | null = null;
        let lockAcqStart: number | null = null;
        for (const ev of unitSidecar) {
          if (ev.event === "ci_wait_start") ciStart = ev.ts;
          else if (ev.event === "ci_settled" && ciStart !== null) {
            intervals.push({ start: ciStart, end: ev.ts, phase: "deferred_ci_wait" });
            ciStart = null;
          } else if (ev.event === "lock_wait_start") {
            lockWaitStart = ev.ts;
          } else if (ev.event === "lock_acquired") {
            if (lockWaitStart !== null && ev.ts > lockWaitStart) {
              intervals.push({ start: lockWaitStart, end: ev.ts, phase: "merge_lock_wait" });
            }
            lockWaitStart = null;
            lockAcqStart = ev.ts;
          } else if (ev.event === "lock_released" && lockAcqStart !== null) {
            intervals.push({ start: lockAcqStart, end: ev.ts, phase: "merge_lock_held" });
            lockAcqStart = null;
          }
        }
        const lastLockReleased = unitSidecar
          .filter((e) => e.event === "lock_released")
          .map((e) => e.ts)
          .sort((a, b) => b - a)[0] ?? null;
        for (const mc of unitMergeCalls) {
          const postFloor = lastLockReleased && mergedAtMs
            ? Math.max(mergedAtMs, lastLockReleased)
            : mergedAtMs;
          if (postFloor && mc.endMs > postFloor) {
            const postStart = Math.max(mc.startMs, postFloor);
            intervals.push({ start: postStart, end: mc.endMs, phase: "merge_post_wait" });
          }
        }
      } else {
        for (const mc of unitMergeCalls) {
          if (mergedAtMs && mergedAtMs >= mc.startMs && mergedAtMs <= mc.endMs) {
            intervals.push({ start: mc.startMs, end: mergedAtMs, phase: "merge_pre_merge" });
            intervals.push({ start: mergedAtMs, end: mc.endMs, phase: "merge_post_wait" });
          } else if (mergedAtMs && mc.startMs > mergedAtMs) {
            // Re-run of merge-pr.ts on already-merged PR (only post-merge wait)
            intervals.push({ start: mc.startMs, end: mc.endMs, phase: "merge_post_wait" });
          } else {
            intervals.push({ start: mc.startMs, end: mc.endMs, phase: "merge_pre_merge" });
          }
        }
      }

      // Classify remaining gaps in [initialEndMs, doneMs] between known events:
      // 1) After last advisor closing check (or last ITERATE handback) before first merge-pr.ts -> merge_queue
      // 2) Short gaps (<120s) between handback -> advisor or advisor -> FINDINGS/ITERATE -> ctrl_overhead
      // 3) Gaps where another unit's merge-pr.ts was running -> merge_queue_other_merge
      // 4) Long idle gaps (>15m) where unit was parked or session paused -> parked_human_wait
      const knownSpans = intervals
        .map((iv) => ({ start: Math.max(dispatchMs, iv.start), end: Math.min(doneMs, iv.end), phase: iv.phase }))
        .filter((iv) => iv.end > iv.start)
        .sort((a, b) => a.start - b.start);

      // Merge overlapping knownSpans to find uncovered gaps
      const mergedKnown: { start: number; end: number }[] = [];
      for (const sp of knownSpans) {
        const last = mergedKnown[mergedKnown.length - 1];
        if (!last || sp.start > last.end) {
          mergedKnown.push({ start: sp.start, end: sp.end });
        } else if (sp.end > last.end) {
          last.end = sp.end;
        }
      }

      const gaps: { start: number; end: number }[] = [];
      let cur = dispatchMs;
      for (const mk of mergedKnown) {
        if (mk.start > cur) gaps.push({ start: cur, end: mk.start });
        cur = Math.max(cur, mk.end);
      }
      if (doneMs > cur) gaps.push({ start: cur, end: doneMs });

      const lastClosingEnd = unitAdvisorCalls
        .filter((a) => a.kind === "closing_1" || a.kind === "closing_2")
        .map((a) => a.endMs)
        .sort((a, b) => b - a)[0] ?? null;

      for (const g of gaps) {
        const dur = g.end - g.start;
        if (dur <= 0) continue;
        // Check if this gap falls while another unit holds the merge lock (prefer sidecar per-unit when available)
        const sidecarUnits = new Set(sidecarByUnit.keys());
        const lockSpansForOverlap = [
          ...sidecarLockSpans,
          ...allRunMergeSpans.filter((m) => !sidecarUnits.has(m.unitNum)),
        ];
        const overlappingOtherMerges = lockSpansForOverlap.filter(
          (m) => m.unitNum !== lu.unitNum && m.endMs > g.start && m.startMs < g.end,
        );
        if (lastClosingEnd && g.start >= lastClosingEnd - 1000 && unitMergeCalls.length > 0 && g.end <= unitMergeCalls[unitMergeCalls.length - 1]!.startMs + 1000) {
          if (dur > 15 * 60 * 1000 && overlappingOtherMerges.length === 0) {
            intervals.push({ start: g.start, end: g.end, phase: "parked_human_wait" });
          } else {
            intervals.push({ start: g.start, end: g.end, phase: "merge_queue_other" });
            for (const om of overlappingOtherMerges) {
              intervals.push({
                start: Math.max(g.start, om.startMs),
                end: Math.min(g.end, om.endMs),
                phase: "merge_queue_other_merge",
              });
            }
          }
        } else if (dur <= 180 * 1000) {
          // Small controller scheduling / ledger.ts / reading gap
          intervals.push({ start: g.start, end: g.end, phase: "ctrl_overhead" });
        } else if (overlappingOtherMerges.length > 0 && g.start >= initialEndMs) {
          intervals.push({ start: g.start, end: g.end, phase: "merge_queue_other" });
          for (const om of overlappingOtherMerges) {
            intervals.push({
              start: Math.max(g.start, om.startMs),
              end: Math.min(g.end, om.endMs),
              phase: "merge_queue_other_merge",
            });
          }
        } else if (dur > 15 * 60 * 1000 && (ledger.parkedMergeUnits.has(lu.unitNum) || ledger.status === "parked" || g.start >= initialEndMs)) {
          intervals.push({ start: g.start, end: g.end, phase: "parked_human_wait" });
        } else {
          // Leave in residual_gap so accounting closure exposes any unmodeled gap!
        }
      }

      // Overlay usage_limit pauses and >60m silent sleep/pause gaps (overrides whatever phase was open)
      for (let i = 0; i < allUnitEvents.length - 1; i++) {
        const curEv = allUnitEvents[i]!;
        const nextEv = allUnitEvents[i + 1]!;
        const dt = nextEv.ts - curEv.ts;
        if (curEv.kind === "usage_limit" && dt > 60_000) {
          intervals.push({ start: curEv.ts, end: nextEv.ts, phase: "usage_limit_pause" });
        } else if (dt > 60 * 60 * 1000) {
          // Check if any reviewer was actively running inside this gap; if not, it is a machine sleep / parked / overnight pause
          const revActive = reviewerSpans.some((r) => r.startMs >= curEv.ts && r.endMs <= nextEv.ts && r.endMs - r.startMs > 60_000);
          if (!revActive) {
            intervals.push({ start: curEv.ts, end: nextEv.ts, phase: "parked_human_wait" });
          }
        }
      }

      const painted = paintIntervalsDetailed(dispatchMs, doneMs, intervals, "residual_gap");
      const phases = painted.phases;
      for (const span of painted.activeWorkSpans) unitActiveWorkSpans.push(span);
      const totalSpanMs = doneMs - dispatchMs;
      const activeSpanMs = Math.max(0, totalSpanMs - phases.parked_human_wait - phases.usage_limit_pause);
      const residualPct = totalSpanMs > 0 ? (phases.residual_gap / totalSpanMs) * 100 : 0;

      // Compute actual GitHub CI duration (from earliest check startedAt to latest completedAt)
      let ghCiActualMs: number | null = null;
      if (gh && gh.checks.length > 0) {
        const starts = gh.checks.map((c) => parseTs(c.startedAt ?? undefined)).filter((x): x is number => x !== null);
        const ends = gh.checks.map((c) => parseTs(c.completedAt ?? undefined)).filter((x): x is number => x !== null);
        if (starts.length > 0 && ends.length > 0) {
          const span = Math.max(...ends) - Math.min(...starts);
          if (span >= 0 && span < 3 * 3600 * 1000) ghCiActualMs = span;
        }
      }

      let ghPostMergeRunMs: number | null = null;
      if (gh && gh.postMergeRuns.length > 0 && mergedAtMs) {
        const mergeEndCap = unitMergeCalls.length ? unitMergeCalls[unitMergeCalls.length - 1]!.endMs + 2 * 60_000 : mergedAtMs + 45 * 60_000;
        const matchedRuns = gh.postMergeRuns.filter((r) => {
          const c = parseTs(r.createdAt);
          const u = parseTs(r.updatedAt);
          return c !== null && u !== null && c >= mergedAtMs - 60_000 && c <= mergedAtMs + 5 * 60_000 && u <= mergeEndCap;
        });
        const ends = matchedRuns.map((r) => parseTs(r.updatedAt)).filter((x): x is number => x !== null);
        if (ends.length > 0) {
          const span = Math.max(...ends) - mergedAtMs;
          if (span >= 0 && span < 60 * 60 * 1000) ghPostMergeRunMs = span;
        }
      }

      unitMetricsList.push({
        runName: ledger.runName,
        repo,
        unitNum: lu.unitNum,
        title: lu.title,
        agentIds: lu.agentIds,
        model,
        prShape: ledger.stackUnits.has(lu.unitNum) ? "stack" : ledger.prShapeDefault,
        state: lu.state,
        prUrl: lu.prUrl,
        prNumber: lu.prNumber,
        hasReviewHunks: ledger.reviewHunkUnits.has(lu.unitNum),
        parkedForMerge: ledger.parkedMergeUnits.has(lu.unitNum),
        dispatchMs,
        firstUnitEventMs,
        unitFirstHandbackMs: firstDoneHandback?.ts ?? null,
        mergedAtMs,
        doneMs,
        totalSpanMs,
        activeSpanMs,
        prSpanMs: mergedAtMs ? mergedAtMs - dispatchMs : null,
        phases,
        residualPct,
        reviewCount: revParsed.length,
        reviewRecheckCount,
        breakerCount,
        securityCount,
        findingsCount,
        iterateCount,
        questionCount,
        watchPrCount,
        watchPrTotalMs,
        ghCiActualMs,
        ghPostMergeRunMs,
        mergePrCalls: unitMergeCalls,
        preEditBuildMs,
        findingsInner,
        iterateInner,
        tokens: unitTokens,
        reviewerTokens,
        additions: gh?.additions ?? null,
        deletions: gh?.deletions ?? null,
        changedFiles: gh?.changedFiles ?? null,
        reconciled: residualPct < 5,
      });
    }

    if (unitMetricsList.length === 0) continue;

    // Run-level wall clock, active time, lane utilization, merge lock held time
    const runStart = Math.min(...unitMetricsList.map((u) => u.dispatchMs));
    const runEnd = Math.max(...unitMetricsList.map((u) => u.doneMs));
    const rawWallMs = runEnd - runStart;

    // Sample every 10 seconds across [runStart, runEnd] for activeWallMs / avgActiveUnits / underfill
    // using painted active work intervals (includes rework, excludes parked/usage-limit waits).
    const STEP = 10_000;
    let activeSamples = 0;
    let totalActiveUnitSamples = 0;
    let underfilledSamples = 0;

    const mergeSpans = allRunMergeSpans;
    const sidecarUnits = new Set(sidecarByUnit.keys());
    const lockSpans = [
      ...sidecarLockSpans,
      ...allRunMergeSpans.filter((m) => !sidecarUnits.has(m.unitNum)),
    ];
    for (let t = runStart; t <= runEnd; t += STEP) {
      let activeUnitsHere = 0;
      let unfinishedUnitsHere = 0;
      for (const u of unitMetricsList) {
        if (u.doneMs > t) unfinishedUnitsHere++;
      }
      for (const [s, e] of unitActiveWorkSpans) {
        if (s <= t && t <= e) activeUnitsHere++;
      }
      const mergeActive = mergeSpans.some((m) => m.startMs <= t && t <= m.endMs);
      const advActive = allAdvisorCalls.some((a) => a.runName === ledger.runName && a.startMs <= t && t <= a.endMs);
      if (activeUnitsHere > 0 || mergeActive || advActive) {
        activeSamples++;
        totalActiveUnitSamples += activeUnitsHere;
        if (activeUnitsHere < Math.min(ledger.laneCap, unfinishedUnitsHere)) {
          underfilledSamples++;
        }
      }
    }

    const activeWallMs = activeSamples * STEP;
    // Exact interval union avoids 10s grid quantization for ~6s sidecar lock holds.
    const sortedLocks = [...lockSpans].filter((x) => x.endMs > x.startMs).sort((a, b) => a.startMs - b.startMs);
    let mergeLockHeldMs = 0;
    let curLock: { s: number; e: number } | null = null;
    for (const l of sortedLocks) {
      if (!curLock) curLock = { s: l.startMs, e: l.endMs };
      else if (l.startMs <= curLock.e) curLock.e = Math.max(curLock.e, l.endMs);
      else {
        mergeLockHeldMs += curLock.e - curLock.s;
        curLock = { s: l.startMs, e: l.endMs };
      }
    }
    if (curLock) mergeLockHeldMs += curLock.e - curLock.s;
    const avgActiveUnits = activeSamples > 0 ? totalActiveUnitSamples / activeSamples : 0;
    const laneUnderfilledWhileReadyMs = underfilledSamples * STEP;

    // Controller tokens during this run's time window
    const ctrlTokens = extractTokens(ctrl.lines, runStart - 60_000, runEnd + 60_000).tokens;

    runs.push({
      runName: ledger.runName,
      ledgerPath,
      repo,
      status: ledger.status,
      advisorId: ledger.advisorId,
      unitCount: ledger.units.length,
      doneUnitCount: ledger.units.filter((u) => /^done\b/i.test(u.state)).length,
      tracedUnitCount: unitMetricsList.length,
      rawWallMs,
      activeWallMs,
      cleanupMs,
      mergeLockHeldMs,
      laneCap: ledger.laneCap,
      avgActiveUnits,
      laneUnderfilledWhileReadyMs,
      parkedCount: ledger.parkedCount,
      advisorTokens,
      controllerTokens: ctrlTokens,
      units: unitMetricsList,
    });
  }

  // ---- Print comprehensive report ----
  const allUnits = runs.flatMap((r) => r.units);
  const doneUnits = allUnits.filter((u) => /^done\b/i.test(u.state));

  console.log(`=== AUTOPILOT TRACE METRICS (from ${values.from}, runs=${runs.length}, tracedUnits=${allUnits.length}, doneUnits=${doneUnits.length}, gh=${Boolean(values.gh)}) ===\n`);

  // 1. Accounting Closure / Reconciliation
  const reconciledCount = doneUnits.filter((u) => u.reconciled).length;
  const maxResidualPct = Math.max(0, ...doneUnits.map((u) => u.residualPct));
  const avgResidualPct = doneUnits.length ? doneUnits.reduce((s, u) => s + u.residualPct, 0) / doneUnits.length : 0;
  console.log("## 1. Accounting Closure (Reconciliation)");
  console.log(
    `Done units reconciled (<5% residual): ${reconciledCount}/${doneUnits.length} (${fmtPct(reconciledCount, doneUnits.length)}) | mean residual=${avgResidualPct.toFixed(2)}% | max=${maxResidualPct.toFixed(2)}%`,
  );
  const unreconciled = doneUnits.filter((u) => !u.reconciled).sort((a, b) => b.residualPct - a.residualPct).slice(0, 10);
  if (unreconciled.length > 0) {
    console.log("Top unreconciled units:");
    for (const u of unreconciled) {
      console.log(
        `  ${u.runName}#u${u.unitNum}: total=${fmtMin(u.totalSpanMs)} residual=${fmtMin(u.phases.residual_gap)} (${u.residualPct.toFixed(1)}%) state=${u.state}`,
      );
    }
  }
  console.log("");

  // 2. Run-level summary & critical path
  console.log("## 2. Run-Level Summary & Lane Utilization");
  console.log(
    "Run | Repo | Units | ActiveWall | PerPR(wall) | AvgUnits/Cap | MergeLock% | Cleanup | Parked",
  );
  for (const r of runs) {
    const perPr = r.doneUnitCount > 0 ? r.activeWallMs / r.doneUnitCount : 0;
    console.log(
      `${r.runName} | ${r.repo} | ${r.doneUnitCount}/${r.unitCount} | ${fmtMin(r.activeWallMs)} | ${fmtMin(perPr)} | ${r.avgActiveUnits.toFixed(2)}/${r.laneCap} | ${fmtPct(r.mergeLockHeldMs, r.activeWallMs)} | ${fmtMin(r.cleanupMs)} | ${r.parkedCount}`,
    );
  }
  const totalActiveRunMs = runs.reduce((s, r) => s + r.activeWallMs, 0);
  const totalMergeLockMs = runs.reduce((s, r) => s + r.mergeLockHeldMs, 0);
  const totalCleanupMs = runs.reduce((s, r) => s + r.cleanupMs, 0);
  const totalDonePrs = runs.reduce((s, r) => s + r.doneUnitCount, 0);
  console.log(
    `TOTAL: ${totalDonePrs} PRs in ${fmtMin(totalActiveRunMs)} active run time -> throughput ${fmtMin(totalActiveRunMs / Math.max(1, totalDonePrs))}/PR | mergeLockHeld=${fmtPct(totalMergeLockMs, totalActiveRunMs)} | cleanup=${fmtMin(totalCleanupMs)}\n`,
  );

  // 3. Per-PR Cycle Time & Phase Breakdown (excluding parked_human_wait)
  const activeSpans = doneUnits.map((u) => u.activeSpanMs);
  const prSpans = doneUnits.map((u) => u.prSpanMs).filter((x): x is number => x !== null);
  console.log("## 3. Per-PR Cycle Time & Phase Breakdown (Active Span = dispatch -> done, excl. parked human wait)");
  console.log(
    `Cycle (dispatch->done):     n=${activeSpans.length} | p50=${fmtMin(percentile(activeSpans, 50))} | p90=${fmtMin(percentile(activeSpans, 90))} | max=${fmtMin(percentile(activeSpans, 100))} | mean=${fmtMin(activeSpans.reduce((a, b) => a + b, 0) / Math.max(1, activeSpans.length))}`,
  );
  if (prSpans.length > 0) {
    console.log(
      `PR Merge (dispatch->merge): n=${prSpans.length} | p50=${fmtMin(percentile(prSpans, 50))} | p90=${fmtMin(percentile(prSpans, 90))} | max=${fmtMin(percentile(prSpans, 100))} | mean=${fmtMin(prSpans.reduce((a, b) => a + b, 0) / prSpans.length)}`,
    );
  }

  const phaseKeys: PhaseKey[] = [
    "spawn",
    "setup_understand",
    "implement_verify",
    "review_wait",
    "review_fix",
    "pr_create",
    "ci_wait",
    "ci_fix",
    "report_handback",
    "goal_check_pause",
    "question_pause",
    "ctrl_overhead",
    "advisor_closing",
    "findings_rework",
    "merge_queue_other_merge",
    "merge_queue_other",
    "deferred_ci_wait",
    "merge_lock_wait",
    "merge_lock_held",
    "merge_pre_merge",
    "merge_post_wait",
    "iterate_rework",
    "residual_gap",
  ];
  const sumActive = doneUnits.reduce((s, u) => s + u.activeSpanMs, 0);
  const sumUsageLimit = doneUnits.reduce((s, u) => s + u.phases.usage_limit_pause, 0);
  const sumParked = doneUnits.reduce((s, u) => s + u.phases.parked_human_wait, 0);
  console.log(`(Excluded pauses: usage_limit_pause=${fmtMin(sumUsageLimit)}, parked_human_wait=${fmtMin(sumParked)})`);
  console.log("\nPhase | Share | Total | Mean | p50 | p90 | Max | NonZero");
  for (const pk of phaseKeys) {
    const vals = doneUnits.map((u) => u.phases[pk]);
    const tot = vals.reduce((a, b) => a + b, 0);
    const nz = vals.filter((v) => v > 1000).length;
    console.log(
      `${pk.padEnd(24)} | ${fmtPct(tot, sumActive).padStart(6)} | ${fmtMin(tot).padStart(7)} | ${fmtMin(tot / Math.max(1, doneUnits.length)).padStart(6)} | ${fmtMin(percentile(vals, 50)).padStart(6)} | ${fmtMin(percentile(vals, 90)).padStart(6)} | ${fmtMin(percentile(vals, 100)).padStart(6)} | ${nz}/${doneUnits.length}`,
    );
  }

  // Sub-breakdowns: pre-edit build, FINDINGS inner, ITERATE inner, CI actual vs watch-pr overhead
  const sumPreEditBuild = doneUnits.reduce((s, u) => s + u.preEditBuildMs, 0);
  const sumFWork = doneUnits.reduce((s, u) => s + u.findingsInner.workMs, 0);
  const sumFRev = doneUnits.reduce((s, u) => s + u.findingsInner.reviewMs, 0);
  const sumFCi = doneUnits.reduce((s, u) => s + u.findingsInner.ciMs, 0);
  const sumIWork = doneUnits.reduce((s, u) => s + u.iterateInner.workMs, 0);
  const sumIRev = doneUnits.reduce((s, u) => s + u.iterateInner.reviewMs, 0);
  const sumICi = doneUnits.reduce((s, u) => s + u.iterateInner.ciMs, 0);
  console.log(`\nSub-breakdowns:`);
  console.log(`  pre_edit_build (inside setup_understand): total=${fmtMin(sumPreEditBuild)}`);
  console.log(`  findings_rework inner: work=${fmtMin(sumFWork)} | re-review=${fmtMin(sumFRev)} | re-CI=${fmtMin(sumFCi)}`);
  console.log(`  iterate_rework inner:  work=${fmtMin(sumIWork)} | re-review=${fmtMin(sumIRev)} | re-CI=${fmtMin(sumICi)}`);

  if (values.gh) {
    const withCi = doneUnits.filter((u) => u.ghCiActualMs !== null && u.phases.ci_wait > 0);
    if (withCi.length > 0) {
      const watchSum = withCi.reduce((s, u) => s + u.phases.ci_wait, 0);
      const ghSum = withCi.reduce((s, u) => s + (u.ghCiActualMs ?? 0), 0);
      console.log(
        `  initial CI wait vs GitHub actual (n=${withCi.length}): watch-pr=${fmtMin(watchSum)} | gh_checks=${fmtMin(ghSum)} | delta(poll/settle/overhead)=${fmtMin(watchSum - ghSum)} (mean ${fmtMin((watchSum - ghSum) / withCi.length)}/PR)`,
      );
    }
    const withPost = doneUnits.filter((u) => u.ghPostMergeRunMs !== null && u.phases.merge_post_wait > 0);
    if (withPost.length > 0) {
      const waitSum = withPost.reduce((s, u) => s + u.phases.merge_post_wait, 0);
      const ghSum = withPost.reduce((s, u) => s + (u.ghPostMergeRunMs ?? 0), 0);
      console.log(
        `  post-merge wait vs GitHub runs (n=${withPost.length}): merge-pr_post_wait=${fmtMin(waitSum)} | gh_runs=${fmtMin(ghSum)} | settle_overhead=${fmtMin(waitSum - ghSum)} (mean ${fmtMin((waitSum - ghSum) / withPost.length)}/PR)`,
      );
    }
  }

  // 4. Stratification
  console.log("\n## 4. Stratification (Active Span per PR)");
  const printGroup = (label: string, list: UnitMetrics[]) => {
    if (list.length === 0) return;
    const sp = list.map((u) => u.activeSpanMs);
    const mean = sp.reduce((a, b) => a + b, 0) / sp.length;
    const findingsRate = list.filter((u) => u.findingsCount > 0).length;
    const iterRate = list.filter((u) => u.iterateCount > 0).length;
    const revMean = list.reduce((s, u) => s + u.reviewCount, 0) / list.length;
    const unitUsd = list.reduce((s, u) => s + u.tokens.calUsd, 0) / list.length;
    const revUsd = list.reduce((s, u) => s + u.reviewerTokens.calUsd, 0) / list.length;
    console.log(
      `  ${label.padEnd(32)} | n=${String(list.length).padStart(3)} | p50=${fmtMin(percentile(sp, 50)).padStart(6)} | p90=${fmtMin(percentile(sp, 90)).padStart(6)} | mean=${fmtMin(mean).padStart(6)} | rev/PR=${revMean.toFixed(2)} | FINDINGS=${fmtPct(findingsRate, list.length)} | ITERATE=${fmtPct(iterRate, list.length)} | calUSD=$${unitUsd.toFixed(2)}+$${revUsd.toFixed(2)}/PR`,
    );
  };
  printGroup("Model: sonnet", doneUnits.filter((u) => u.model === "sonnet"));
  printGroup("Model: opus", doneUnits.filter((u) => u.model === "opus"));
  printGroup("Shape: standalone", doneUnits.filter((u) => u.prShape === "standalone"));
  printGroup("Shape: stack", doneUnits.filter((u) => u.prShape === "stack"));
  printGroup("Boundary: has review hunks", doneUnits.filter((u) => u.hasReviewHunks));
  printGroup("Boundary: clean (no hunks)", doneUnits.filter((u) => !u.hasReviewHunks));
  printGroup("Rework: clean (0 F, 0 I)", doneUnits.filter((u) => u.findingsCount === 0 && u.iterateCount === 0));
  printGroup("Rework: had FINDINGS", doneUnits.filter((u) => u.findingsCount > 0));
  printGroup("Rework: had ITERATE", doneUnits.filter((u) => u.iterateCount > 0));
  const repos = [...new Set(doneUnits.map((u) => u.repo))];
  for (const rp of repos) {
    printGroup(`Repo: ${rp}`, doneUnits.filter((u) => u.repo === rp));
  }

  // 5. Gate Yield
  console.log("\n## 5. Gate Yield (Reviewers & Advisor)");
  const revTypes = [...new Set(allReviewers.map((r) => r.agentType))];
  for (const rt of revTypes) {
    const list = allReviewers.filter((r) => r.agentType === rt);
    const durSum = list.reduce((s, r) => s + r.durationMs, 0);
    const openFix = list.filter((r) => r.verdict === "OPEN_OR_FIX").length;
    const pass = list.filter((r) => r.verdict === "PASS").length;
    const editedAfter = list.filter((r) => r.triggeredCodeEditAfter).length;
    const rechecks = list.filter((r) => r.isRecheck).length;
    console.log(
      `  ${rt.padEnd(20)} | calls=${String(list.length).padStart(3)} (recheck=${rechecks}) | time=${fmtMin(durSum).padStart(7)} (p50=${fmtMin(percentile(list.map((x) => x.durationMs), 50))}, p90=${fmtMin(percentile(list.map((x) => x.durationMs), 90))}) | PASS=${pass} OPEN/FIX=${openFix} | editedAfter=${editedAfter} (${fmtPct(editedAfter, list.length)})`,
    );
  }
  const advKinds: AdvisorCallRecord["kind"][] = ["contract", "question", "closing_1", "closing_2", "failure", "final"];
  for (const ak of advKinds) {
    const list = allAdvisorCalls.filter((a) => a.kind === ak);
    if (list.length === 0) continue;
    const durSum = list.reduce((s, a) => s + a.durationMs, 0);
    const verdicts: Record<string, number> = {};
    for (const a of list) verdicts[a.verdict] = (verdicts[a.verdict] ?? 0) + 1;
    console.log(
      `  advisor:${ak.padEnd(12)} | calls=${String(list.length).padStart(3)} | time=${fmtMin(durSum).padStart(7)} (p50=${fmtMin(percentile(list.map((x) => x.durationMs), 50))}, p90=${fmtMin(percentile(list.map((x) => x.durationMs), 90))}) | verdicts=${JSON.stringify(verdicts)}`,
    );
  }

  // 6. Friction catalog
  console.log("\n## 6. Friction & Rework Event Catalog");
  const fricCats = [...new Set(allFrictions.map((f) => f.category))];
  const fricSummary = fricCats
    .map((cat) => {
      const list = allFrictions.filter((f) => f.category === cat);
      const dur = list.reduce((s, f) => s + f.durationMs, 0);
      return { cat, count: list.length, dur };
    })
    .sort((a, b) => b.dur - a.dur || b.count - a.count);
  for (const fs of fricSummary) {
    console.log(`  ${fs.cat.padEnd(28)} | count=${String(fs.count).padStart(4)} | measured_time=${fmtMin(fs.dur).padStart(7)}`);
  }

  // 7. Top 10 slowest PRs
  console.log("\n## 7. Top 10 Slowest PRs (Active Span)");
  const slowest = [...doneUnits].sort((a, b) => b.activeSpanMs - a.activeSpanMs).slice(0, 10);
  for (const u of slowest) {
    const topPhases = phaseKeys
      .map((k) => [k, u.phases[k]] as const)
      .filter(([, v]) => v >= 60_000)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([k, v]) => `${k}=${fmtMin(v)}`)
      .join(", ");
    console.log(
      `  ${u.runName}#u${u.unitNum} (${u.model}, PR#${u.prNumber ?? "?"}): ${fmtMin(u.activeSpanMs)} | ${topPhases}`,
    );
  }

  // 8. Token & Weekly-Quota Accounting (Full Tree)
  console.log("\n## 8. Token & Weekly-Quota Accounting (Full Tree)");
  const ctrlTokAll = emptyTokens();
  const advTokAll = emptyTokens();
  const unitOpusTok = emptyTokens();
  const unitSonnetTok = emptyTokens();
  const revInitTok = emptyTokens();
  const revRecheckTok = emptyTokens();
  for (const r of runs) {
    addTokens(ctrlTokAll, r.controllerTokens);
    addTokens(advTokAll, r.advisorTokens);
    for (const u of r.units) {
      addTokens(u.model === "sonnet" ? unitSonnetTok : unitOpusTok, u.tokens);
    }
  }
  for (const rv of allReviewers) {
    addTokens(rv.isRecheck ? revRecheckTok : revInitTok, rv.tokens);
  }
  const quotaRows: Array<[string, TokenTotals]> = [
    ["controller", ctrlTokAll],
    ["advisor", advTokAll],
    ["unit_opus", unitOpusTok],
    ["unit_sonnet", unitSonnetTok],
    ["reviewer_initial", revInitTok],
    ["reviewer_recheck", revRecheckTok],
  ];
  const grandTok = emptyTokens();
  for (const [, t] of quotaRows) addTokens(grandTok, t);
  console.log("Role             | Calls | Out(M) | C5m(M) | C1h(M) | CRead(M) | CalUSD  | Share | StdUSD  | AvgCtx | 5mCliffs");
  for (const [label, t] of quotaRows) {
    if (t.apiCalls === 0) continue;
    const avgK = Math.round(t.sumCtx / t.apiCalls / 1000);
    console.log(
      `${label.padEnd(16)} | ${String(t.apiCalls).padStart(5)} | ${(t.output / 1e6).toFixed(2).padStart(6)} | ${(t.cache5m / 1e6).toFixed(2).padStart(6)} | ${(t.cache1h / 1e6).toFixed(2).padStart(6)} | ${(t.cacheRead / 1e6).toFixed(1).padStart(8)} | $${t.calUsd.toFixed(2).padStart(6)} | ${fmtPct(t.calUsd, grandTok.calUsd).padStart(5)} | $${t.stdUsd.toFixed(2).padStart(6)} | ${String(avgK).padStart(5)}K | ${String(t.cliffCount).padStart(2)} ($${t.cliffUsd.toFixed(2)})`,
    );
  }
  console.log(
    `${"TOTAL".padEnd(16)} | ${String(grandTok.apiCalls).padStart(5)} | ${(grandTok.output / 1e6).toFixed(2).padStart(6)} | ${(grandTok.cache5m / 1e6).toFixed(2).padStart(6)} | ${(grandTok.cache1h / 1e6).toFixed(2).padStart(6)} | ${(grandTok.cacheRead / 1e6).toFixed(1).padStart(8)} | $${grandTok.calUsd.toFixed(2).padStart(6)} | 100.0% | $${grandTok.stdUsd.toFixed(2).padStart(6)} |   -    | ${String(grandTok.cliffCount).padStart(2)} ($${grandTok.cliffUsd.toFixed(2)})`,
  );
  if (totalDonePrs > 0) {
    console.log(
      `Per-PR quota: calUSD=$${(grandTok.calUsd / totalDonePrs).toFixed(2)}/PR | stdUSD=$${(grandTok.stdUsd / totalDonePrs).toFixed(2)}/PR | 5m-cliff waste=${fmtPct(grandTok.cliffUsd, grandTok.calUsd)}`,
    );
  }

  if (values.json) {
    writeFileSync(
      values.json,
      JSON.stringify({ runs, reviewers: allReviewers, advisorCalls: allAdvisorCalls, frictions: allFrictions }, null, 2),
    );
    console.log(`\nWrote JSON dataset to ${values.json}`);
  }
}

if (import.meta.main) await main();
