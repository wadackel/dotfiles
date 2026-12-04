#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null

import { readFileSync } from "node:fs";
import { appendFile, readFile, stat, writeFile } from "node:fs/promises";
import { text } from "node:stream/consumers";
import {
  callClaude,
  composeLLMInput,
  dailyNotePath,
  debounceStatePath,
  escapeObsidianSyntax,
  formatEntryLines,
  insertPlaceholderEntry,
  isThrowawaySession,
  nowTimestamp,
  repoNameFor,
  saveDebounceState,
  shouldRunLLM,
  upsertDailyNote,
} from "../../agents/memo/memo-shared.ts";
import type { SessionInput, Turn } from "../../agents/scripts/vocab-propose.ts";
import {
  beginSummaryPublication,
  publishSummary,
  type SummaryTicket,
} from "../../agents/memo/summary-publisher.ts";

// --- Types ---

interface ContentBlock {
  type: string;
  text?: string;
  name?: string;
  content?: unknown;
  is_error?: boolean;
}

interface TranscriptEntry {
  type: string;
  subtype?: string;
  isMeta?: boolean;
  message?: {
    content: string | ContentBlock[];
  };
  summary?: string;
}

// --- Logging ---

function logFilePath(): string {
  return `${process.env.TMPDIR ?? "/tmp"}/claude-memo.log`;
}

async function rotateLog(): Promise<void> {
  const path = logFilePath();
  try {
    const info = await stat(path);
    if (info.size > 200 * 1024) {
      const content = await readFile(path, "utf8");
      const lines = content.split("\n");
      await writeFile(path, lines.slice(-500).join("\n") + "\n");
    }
  } catch {
    // ignore
  }
}

async function log(msg: string): Promise<void> {
  const ts = new Date().toISOString().replace("T", " ").slice(0, 19);
  await appendFile(logFilePath(), `[${ts}] ${msg}\n`);
}

// --- Transcript Parsing ---

function parseTranscript(path: string): TranscriptEntry[] {
  const raw = readFileSync(path, "utf8");
  return raw
    .split("\n")
    .filter((line) => line.trim())
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as TranscriptEntry];
      } catch {
        return [];
      }
    });
}

// --- Extraction ---

const NOISE_PATTERNS: RegExp[] = [
  /^Implement the following plan/,
  /^<command-(name|message|args)>/,
  /^<local-command-(caveat|stdout|stderr)>/,
  /^<task-notification>/,
  /^<bash-(input|stdout|stderr)>/,
  /^@\S+:\d+\s*$/,
  /^\/\w/,
  /^\[Request interrupted/,
  /^ok$/i,
  /^はい$/,
  /^いいね$/,
  /^yes$/i,
  /^no$/i,
  /^done$/i,
  /^continue$/i,
  /^続けて$/,
];

function isNoise(text: string): boolean {
  const t = text.trim();
  if (t.length <= 5) return true;
  return NOISE_PATTERNS.some((p) => p.test(t));
}

// The desktop app puts a <system-reminder> (the worktree notice) ahead of the
// person's words in the same message, so dropping only messages that start
// with one would still take the notice for the first prompt.
const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

function userEntryTexts(e: TranscriptEntry): string[] {
  if (e.type !== "user" || e.isMeta === true) return [];
  const content = e.message?.content;
  const raw = typeof content === "string"
    ? [content]
    : Array.isArray(content)
    ? content.filter((b) => b.type === "text" && b.text).map((b) => b.text!)
    : [];
  return raw.map((t) => t.replace(SYSTEM_REMINDER, "").trim()).filter(Boolean);
}

export function extractUserTexts(entries: TranscriptEntry[]): string[] {
  return entries.flatMap(userEntryTexts);
}

function extractAssistantTexts(entries: TranscriptEntry[]): string[] {
  const texts: string[] = [];
  for (const e of entries) {
    if (e.type !== "assistant" || !Array.isArray(e.message?.content)) continue;
    for (const block of e.message!.content as ContentBlock[]) {
      if (block.type === "text" && block.text?.trim()) {
        texts.push(block.text);
      }
    }
  }
  return texts;
}

function toolUseCounts(entries: TranscriptEntry[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const e of entries) {
    const content = e.message?.content;
    if (e.type !== "assistant" || !Array.isArray(content)) continue;
    for (const block of content) {
      if (block.type === "tool_use" && block.name) {
        counts.set(block.name, (counts.get(block.name) ?? 0) + 1);
      }
    }
  }
  return counts;
}

function extractToolSummary(entries: TranscriptEntry[]): string {
  return [...toolUseCounts(entries).entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, count]) => `${name}: ${count}`)
    .join(", ");
}

export function countToolUses(entries: TranscriptEntry[]): number {
  let count = 0;
  for (const n of toolUseCounts(entries).values()) count += n;
  return count;
}

function extractNonNoiseUserTexts(entries: TranscriptEntry[]): string[] {
  return extractUserTexts(entries).filter((t) => !isNoise(t));
}

// countUserMessages は debounce 用で tool_result を含む user エントリまで数えるため、
// 使い捨て判定には流用できない。
export function countNonNoiseUserMessages(entries: TranscriptEntry[]): number {
  return extractNonNoiseUserTexts(entries).length;
}

export function countUserMessages(entries: TranscriptEntry[]): number {
  return entries.filter((e) => e.type === "user" && e.isMeta !== true).length;
}

// --- Heuristic Summary ---

export function heuristicSummary(entries: TranscriptEntry[]): string {
  // 1. First non-noise user prompt
  const userTexts = extractUserTexts(entries);
  for (const text of userTexts) {
    if (!isNoise(text)) {
      return text.replace(/\n/g, " ").slice(0, 100).trimEnd();
    }
  }

  // 2. First assistant text (if all user prompts are noise)
  const assistantTexts = extractAssistantTexts(entries);
  if (assistantTexts.length > 0) {
    return assistantTexts[0].replace(/\n/g, " ").slice(0, 100).trimEnd();
  }

  // 3. Tool usage as last resort
  const tools = extractToolSummary(entries);
  if (tools) return `${tools} を使用`;

  return "";
}

// --- LLM Context Builder ---

export function buildLLMInput(entries: TranscriptEntry[]): string {
  return composeLLMInput(
    extractNonNoiseUserTexts(entries),
    extractAssistantTexts(entries),
  );
}

export function extractTurns(entries: TranscriptEntry[]): Turn[] {
  const turns: Turn[] = [];
  for (const e of entries) {
    const content = e.message?.content;
    if (e.type === "user" && e.isMeta !== true) {
      for (const text of userEntryTexts(e)) {
        if (!isNoise(text)) turns.push({ role: "user", text });
      }
    } else if (e.type === "assistant" && Array.isArray(content)) {
      for (const block of content as ContentBlock[]) {
        if (block.type === "text" && block.text?.trim()) {
          turns.push({ role: "assistant", text: block.text });
        }
      }
    }
  }
  return turns;
}

// Loaded only when used, so a missing or broken vocabulary module never stops
// the memo itself.
export async function proposeVocab(
  input: Omit<SessionInput, "home" | "tmpdir">,
  load = () => import("../../agents/scripts/vocab-propose.ts"),
): Promise<void> {
  try {
    const home = process.env.HOME;
    if (!home) return;
    const { proposeFromSession } = await load();
    const r = await proposeFromSession({
      ...input,
      home,
      tmpdir: process.env.TMPDIR ?? "/tmp",
    });
    await log(`VOCAB: ${r.note}`);
  } catch (e) {
    await log(`VOCAB ERROR: ${e}`);
  }
}

// --- Main ---

async function main(): Promise<void> {
  // callClaude は子 `claude -p` セッションに --safe-mode を渡して hooks を止めているが、
  // safe-mode を将来外した場合や他所から本 hook が発火する経路が生えた場合に備え、
  // 親から伝播した env による早期 return を二段目の保険として残す。
  if (process.env.CLAUDE_MEMO_SKIP === "1") {
    await log("SKIP: CLAUDE_MEMO_SKIP=1 (recursion guard)");
    return;
  }

  // ヘッドレスの検証用セッションはツールを使うので、使い捨て判定では落ちない。
  // Claude Code は継いだ値が cli のときだけ sdk-cli に書き換えるので、
  // VS Code や Agent SDK から起動した claude -p はここでは除外されない。
  if (process.env.CLAUDE_CODE_ENTRYPOINT === "sdk-cli") {
    await log("SKIP: headless session (CLAUDE_CODE_ENTRYPOINT=sdk-cli)");
    return;
  }

  await rotateLog();

  const stdinData = await text(process.stdin);

  let hookData: { session_id?: string; transcript_path?: string; cwd?: string };
  try {
    hookData = JSON.parse(stdinData);
  } catch {
    const preview = stdinData.slice(0, 200).replace(/\n/g, "\\n");
    await log(
      `ERROR: failed to parse stdin JSON (len=${stdinData.length}): ${preview}`,
    );
    return;
  }

  const sessionId = hookData.session_id ?? "";
  const transcriptPath = hookData.transcript_path ?? "";
  const cwd = hookData.cwd ?? process.cwd();

  await log(
    `START: session=${sessionId.slice(0, 8)} transcript=${transcriptPath}`,
  );

  if (!transcriptPath) {
    await log("SKIP: no transcript_path");
    return;
  }

  let entries: TranscriptEntry[];
  try {
    entries = parseTranscript(transcriptPath);
  } catch (e) {
    await log(`SKIP: cannot parse transcript: ${e}`);
    return;
  }

  const nonNoiseUserCount = countNonNoiseUserMessages(entries);
  if (isThrowawaySession(nonNoiseUserCount, countToolUses(entries))) {
    await log(
      `SKIP: throwaway session (nonNoiseUserCount=${nonNoiseUserCount})`,
    );
    return;
  }

  const repoName = await repoNameFor(cwd);
  const vocab = proposeVocab({
    agent: "claude",
    sessionId,
    cwd,
    repo: repoName,
    turns: extractTurns(entries),
  });
  let publication: Promise<SummaryTicket | null> | undefined;
  try {
    const sessionShort = sessionId.slice(0, 8);
    const timestamp = nowTimestamp();
    const dailyPath = dailyNotePath();
    try {
      await stat(dailyPath);
    } catch {
      await log(`SKIP: daily note not found: ${dailyPath}`);
      return;
    }

    // Check if entry already exists (from a previous Stop invocation)
    const dailyContent = readFileSync(dailyPath, "utf8");
    const hasExistingEntry = dailyContent.includes(`/${sessionShort})`);

    const userCount = countUserMessages(entries);
    const statePath = debounceStatePath("claude", sessionShort);
    const runLLM = shouldRunLLM(statePath, userCount);

    if (!runLLM && hasExistingEntry) {
      await log(`DEBOUNCE: skip (userCount=${userCount}, entry exists)`);
      return;
    }

    // Phase 1: Heuristic summary — write immediately as placeholder (single line)
    const heuristic = heuristicSummary(entries);
    if (!heuristic) {
      await log("SKIP: no summary extractable");
      return;
    }

    const heuristicLine = `- ${timestamp} - \`(${repoName}/${sessionShort})\` ${
      escapeObsidianSyntax(heuristic)
    }`;
    if (insertPlaceholderEntry(dailyPath, sessionShort, heuristicLine)) {
      await log(`HEURISTIC: ${heuristicLine}`);
    }

    // Phase 2: LLM summary — runs only when there are new user messages
    if (!runLLM) {
      await log(`DEBOUNCE: skip LLM (userCount=${userCount}, no new messages)`);
      return;
    }

    saveDebounceState(statePath, userCount);

    let condensed = buildLLMInput(entries);
    if (!condensed) {
      await log("WAIT: empty summary input; awaiting transcript text");
      const deadline = performance.now() + 1000;
      while (!condensed && performance.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        try {
          condensed = buildLLMInput(parseTranscript(transcriptPath));
        } catch (error) {
          await log(`SKIP: cannot reread transcript: ${error}`);
          return;
        }
      }
      if (!condensed) {
        await log("SKIP: empty summary input after transcript wait");
        return;
      }
    }
    await log(
      `LLM: calling claude -p (haiku) (userCount=${userCount}, condensed=${condensed.length} chars)`,
    );

    publication = beginSummaryPublication({
      homeDir: process.env.HOME ?? "",
      agent: "claude",
      sessionId,
    }, log).catch(() => null);
    const llmResult = await callClaude(
      condensed,
      "Claude Code",
      {
        onStderr: (msg) => log(`LLM ERROR: ${msg}`),
        extraEnv: { CLAUDE_MEMO_SKIP: "1" },
      },
    );
    if (!llmResult) {
      await log("LLM: no result, keeping the existing entry");
      return;
    }

    const llmLines = formatEntryLines(llmResult, {
      timestamp,
      repoName,
      sessionShort,
    });

    upsertDailyNote(dailyPath, sessionShort, llmLines);
    await log(`LLM UPDATED: ${llmLines.join(" | ")}`);
    await publishSummary(await publication, llmResult.task ?? "", log);
  } finally {
    await Promise.all([vocab, publication]);
  }
}

if (import.meta.main) {
  main().catch(async (e) => {
    await log(`FATAL: ${e}`);
  });
}
