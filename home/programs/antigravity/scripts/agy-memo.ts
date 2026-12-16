#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null

// Writes the daily-note memo and Agentower's task line for Antigravity CLI
// (agy) sessions. ../default.nix registers it as a Stop hook. The hook only
// validates and hands off to a detached worker: agy kills a hook after five
// seconds and waits on an inherited stdout, while the summary call takes longer.

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { appendFile, readFile, stat, writeFile } from "node:fs/promises";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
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

export interface TranscriptStep {
  type?: string;
  content?: string;
  tool_calls?: Array<{ name?: string }>;
}

export interface HookData {
  conversationId: string;
  cwd?: string;
  transcriptPath: string;
}

// --- Logging ---

function logFilePath(): string {
  return `${process.env.TMPDIR ?? "/tmp"}/agy-memo.log`;
}

async function log(msg: string): Promise<void> {
  try {
    const path = logFilePath();
    const info = await stat(path).catch(() => null);
    if (info && info.size > 200 * 1024) {
      const lines = (await readFile(path, "utf8")).split("\n");
      await writeFile(path, lines.slice(-500).join("\n") + "\n");
    }
    const ts = new Date().toISOString().replace("T", " ").slice(0, 19);
    await appendFile(path, `[${ts}] ${msg}\n`);
  } catch {
    // memo logging must not break agy hooks
  }
}

// --- Transcript ---

export function parseTranscript(raw: string): TranscriptStep[] {
  return raw.split("\n").filter((line) => line.trim()).flatMap((line) => {
    try {
      const v: unknown = JSON.parse(line);
      return v && typeof v === "object" && !Array.isArray(v)
        ? [v as TranscriptStep]
        : [];
    } catch {
      return [];
    }
  });
}

const NOISE_PATTERNS: RegExp[] = [
  /^\/\w/,
  /^@\S+:\d+\s*$/,
  /^ok$/i,
  /^はい$/,
  /^いいね$/,
  /^yes$/i,
  /^no$/i,
  /^done$/i,
  /^continue$/i,
  /^続けて$/,
];

export function isNoise(text: string): boolean {
  const t = text.trim();
  if (t.length <= 5) return true;
  return NOISE_PATTERNS.some((p) => p.test(t));
}

function stripControls(raw: string): string {
  return Array.from(raw, (ch) => {
    const code = ch.charCodeAt(0);
    return code <= 0x1f || code === 0x7f ? " " : ch;
  }).join("");
}

// agy stores the typed prompt inside <USER_REQUEST>, followed by metadata it
// adds itself (local time, expanded skill bodies, settings changes); a step
// without the tag would hand that metadata over as the prompt.
const USER_REQUEST = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/;

function userRequest(step: TranscriptStep): string {
  if (step.type !== "USER_INPUT" || typeof step.content !== "string") return "";
  const m = step.content.match(USER_REQUEST);
  return m ? m[1].trim() : "";
}

function assistantText(step: TranscriptStep): string {
  return step.type === "PLANNER_RESPONSE" && typeof step.content === "string"
    ? step.content.trim()
    : "";
}

export function extractUserTexts(steps: TranscriptStep[]): string[] {
  return steps.map(userRequest).filter(Boolean);
}

function extractAssistantTexts(steps: TranscriptStep[]): string[] {
  return steps.map(assistantText).filter(Boolean);
}

export function countPromptSteps(steps: TranscriptStep[]): number {
  return steps.filter((s) => s.type === "USER_INPUT").length;
}

function nonNoiseUserTexts(steps: TranscriptStep[]): string[] {
  return extractUserTexts(steps).filter((t) => !isNoise(t));
}

function toolUseCounts(steps: TranscriptStep[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const step of steps) {
    if (step.type !== "PLANNER_RESPONSE" || !Array.isArray(step.tool_calls)) {
      continue;
    }
    for (const call of step.tool_calls) {
      if (call?.name) counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
    }
  }
  return counts;
}

export function countToolUses(steps: TranscriptStep[]): number {
  let count = 0;
  for (const n of toolUseCounts(steps).values()) count += n;
  return count;
}

export function heuristicSummary(steps: TranscriptStep[]): string {
  const first = nonNoiseUserTexts(steps)[0];
  if (first) {
    return stripControls(first).replace(/\s+/g, " ").slice(0, 100).trimEnd();
  }
  const answer = extractAssistantTexts(steps)[0];
  if (answer) {
    return stripControls(answer).replace(/\s+/g, " ").slice(0, 100).trimEnd();
  }
  const tools = [...toolUseCounts(steps).entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, count]) => `${name}: ${count}`)
    .join(", ");
  return tools ? `${tools} を使用` : "";
}

export function buildLLMInput(steps: TranscriptStep[]): string {
  return composeLLMInput(
    nonNoiseUserTexts(steps).map(stripControls),
    extractAssistantTexts(steps).map(stripControls),
  );
}

export function extractTurns(steps: TranscriptStep[]): Turn[] {
  const turns: Turn[] = [];
  for (const step of steps) {
    const user = userRequest(step);
    if (user && !isNoise(user)) turns.push({ role: "user", text: user });
    const answer = assistantText(step);
    if (answer) turns.push({ role: "assistant", text: answer });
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
    await log(`WORKER VOCAB: ${r.note}`);
  } catch (e) {
    await log(`WORKER VOCAB ERROR: ${e}`);
  }
}

// --- Hook data ---

// A subagent fires Stop under its own conversation; from agy 1.5.22 on it
// carries the root conversation's id, and its memo belongs to the parent.
export function validateHookData(raw: unknown): HookData | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = r.conversationId;
  const path = r.transcriptPath;
  const cwd = r.cwd;
  const root = r.rootConversationId;
  if (typeof id !== "string" || !id) return null;
  if (typeof path !== "string" || !path) return null;
  if (cwd !== undefined && typeof cwd !== "string") return null;
  if (typeof root === "string" && root && root !== id) return null;
  return {
    conversationId: id,
    cwd: cwd as string | undefined,
    transcriptPath: path,
  };
}

// The command is the script itself, so the worker starts through the same
// shebang as the hook and gets the flags that keep the cwd's bunfig.toml and
// .env out.
export function buildWorkerArgs(scriptPath: string, data: HookData): string[] {
  return [scriptPath, "--worker", JSON.stringify(data)];
}

function spawnWorker(data: HookData): void {
  const [command, ...args] = buildWorkerArgs(
    fileURLToPath(import.meta.url),
    data,
  );
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

// --- Main ---

async function mainHook(): Promise<void> {
  const raw = await text(process.stdin);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    await log(`ERROR: failed to parse stdin JSON len=${raw.length}`);
    return;
  }
  const data = validateHookData(parsed);
  if (!data) {
    await log("SKIP: invalid hook data or subagent");
    return;
  }
  spawnWorker(data);
}

async function mainWorker(input: HookData): Promise<void> {
  const sessionId = input.conversationId;
  const sessionShort = sessionId.slice(0, 8);
  const cwd = input.cwd ?? process.cwd();
  await log(`WORKER START: session=${sessionShort} cwd=${cwd}`);

  let steps: TranscriptStep[];
  try {
    steps = parseTranscript(readFileSync(input.transcriptPath, "utf8"));
  } catch (e) {
    await log(`WORKER SKIP: cannot read transcript: ${e}`);
    return;
  }

  // A transcript without any prompt step is a subagent's on agy 1.5.21,
  // where nothing in the hook payload tells it apart.
  if (countPromptSteps(steps) === 0) {
    await log("WORKER SKIP: no prompt in transcript (subagent)");
    return;
  }
  const nonNoiseUserCount = nonNoiseUserTexts(steps).length;
  if (isThrowawaySession(nonNoiseUserCount, countToolUses(steps))) {
    await log(
      `WORKER SKIP: throwaway session (userCount=${nonNoiseUserCount})`,
    );
    return;
  }

  const dailyPath = dailyNotePath();
  try {
    await stat(dailyPath);
  } catch {
    await log(`WORKER SKIP: daily note not found: ${dailyPath}`);
    return;
  }

  const repoName = await repoNameFor(cwd);
  const timestamp = nowTimestamp();
  const userCount = extractUserTexts(steps).length;
  const statePath = debounceStatePath("agy", sessionShort);
  const runLLM = shouldRunLLM(statePath, userCount);
  const hasExistingEntry = readFileSync(dailyPath, "utf8").includes(
    `/${sessionShort})`,
  );
  if (!runLLM && hasExistingEntry) {
    await log(`WORKER DEBOUNCE: skip (userCount=${userCount}, entry exists)`);
    return;
  }

  const heuristic = heuristicSummary(steps);
  if (!heuristic) {
    await log("WORKER SKIP: no summary extractable");
    return;
  }
  const heuristicLine = `- ${timestamp} - \`(${repoName}/${sessionShort})\` ${
    escapeObsidianSyntax(heuristic)
  }`;
  if (insertPlaceholderEntry(dailyPath, sessionShort, heuristicLine)) {
    await log(`WORKER HEURISTIC: ${heuristicLine}`);
  }
  if (!runLLM) {
    await log(`WORKER DEBOUNCE: skip LLM (userCount=${userCount})`);
    return;
  }

  const vocab = proposeVocab({
    agent: "agy",
    sessionId,
    cwd,
    repo: repoName,
    turns: extractTurns(steps),
  });
  let publication: Promise<SummaryTicket | null> | undefined;
  try {
    const condensed = buildLLMInput(steps);
    await log(
      `WORKER LLM: calling claude -p (haiku) (userCount=${userCount}, condensed=${condensed.length} chars)`,
    );
    publication = beginSummaryPublication({
      homeDir: process.env.HOME ?? "",
      agent: "agy",
      sessionId,
    }, log).catch(() => null);
    const llmResult = await callClaude(condensed, "Antigravity CLI", {
      onStderr: (msg) => log(`WORKER LLM ERROR: ${msg}`),
    });
    if (!llmResult) {
      await log("WORKER LLM: no result, keeping the existing entry");
      return;
    }
    const llmLines = formatEntryLines(llmResult, {
      timestamp,
      repoName,
      sessionShort,
    });
    upsertDailyNote(dailyPath, sessionShort, llmLines);
    await log(`WORKER LLM UPDATED: ${llmLines.join(" | ")}`);
    saveDebounceState(statePath, userCount);
    await publishSummary(await publication, llmResult.task ?? "", log);
  } finally {
    await Promise.all([vocab, publication]);
  }
}

async function main(): Promise<void> {
  const [mode, payload] = process.argv.slice(2);
  if (mode !== "--worker") {
    await mainHook();
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload ?? "{}");
  } catch (e) {
    await log(`WORKER ERROR: invalid argv JSON: ${e}`);
    return;
  }
  const input = validateHookData(parsed);
  if (!input) {
    await log("WORKER ERROR: invalid argv data");
    return;
  }
  await mainWorker(input);
}

if (import.meta.main) {
  main().catch(async (e) => {
    await log(`FATAL: ${e}`);
  });
}
