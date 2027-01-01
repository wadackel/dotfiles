#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null

// opencode session-end memo: bridges opencode sessions → Obsidian Daily Note.
// Invoked by home/programs/opencode/plugin/index.ts on experimental.idle,
// started by its path with stdin = JSON {session_id, cwd}. The plugin already
// detaches the worker (unref + ignored stdio), so this script runs the
// heuristic-write → debounce → Claude → upsert flow inline rather than the
// two-stage mainHook/mainWorker structure used by codex-memo.

import { readFileSync } from "node:fs";
import { appendFile, readFile, stat, writeFile } from "node:fs/promises";
import { text } from "node:stream/consumers";
import { run } from "../../agents/lib/proc.ts";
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

interface HookData {
  session_id: string;
  cwd?: string;
}

export interface MessageRow {
  id: string;
  role: "user" | "assistant" | string;
}

export interface PartRow {
  message_id: string;
  type: string;
  text: string | null;
  tool: string | null;
}

export interface ParseResult {
  user: string[];
  assistant: string[];
  toolCounts: Map<string, number>;
}

// --- Logging ---

const LOG_FILE = `${process.env.TMPDIR ?? "/tmp"}/opencode-memo.log`;
const MAX_LOG_BYTES = 200 * 1024;

async function rotateLog(): Promise<void> {
  try {
    const info = await stat(LOG_FILE);
    if (info.size > MAX_LOG_BYTES) {
      const content = await readFile(LOG_FILE, "utf8");
      const lines = content.split("\n");
      await writeFile(LOG_FILE, lines.slice(-500).join("\n") + "\n");
    }
  } catch {
    // no log yet
  }
}

async function log(msg: string): Promise<void> {
  try {
    const ts = new Date().toISOString().replace("T", " ").slice(0, 19);
    await appendFile(LOG_FILE, `[${ts}] ${msg}\n`);
  } catch {
    // memo logging must not break opencode plugin
  }
}

// --- Hook validation ---

// Format documented and validated empirically against opencode 2.5.1 SQLite
// (`SELECT id FROM session_v2;` returns rows like ses_207e...).
const SESSION_ID_RE = /^ses_[A-Za-z0-9]+$/;

export function validateHookData(raw: unknown): HookData | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const sessionId = r.session_id;
  const cwd = r.cwd;
  if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) {
    return null;
  }
  if (cwd !== undefined && typeof cwd !== "string") return null;
  return {
    session_id: sessionId,
    cwd: cwd as string | undefined,
  };
}

// --- Noise patterns + heuristic ---

const NOISE_PATTERNS: RegExp[] = [
  /^# AGENTS\.md/,
  /^<skill>/,
  /^<command-message>/,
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

// --- SQLite I/O (impure; tested only via integration) ---

function dbPath(): string {
  return `${process.env.HOME}/.local/share/opencode/opencode.db`;
}

async function runSqliteJson(query: string): Promise<unknown[]> {
  const { code, stdout, stderr } = await run("sqlite3", [
    "-json",
    dbPath(),
    query,
  ]);
  if (code !== 0) {
    const errMsg = stderr.trim().slice(0, 200);
    throw new Error(`sqlite3 exit=${code}: ${errMsg}`);
  }
  const out = stdout.trim();
  if (!out) return [];
  return JSON.parse(out) as unknown[];
}

async function getRowsForSession(
  sessionId: string,
): Promise<{ messages: MessageRow[]; parts: PartRow[] }> {
  // session_id was already validated against SESSION_ID_RE before reaching
  // here, so direct interpolation is injection-safe.
  const messageQuery =
    `SELECT id, type AS role FROM session_message WHERE session_id = '${sessionId}' AND type IN ('user', 'assistant') ORDER BY seq`;
  // v2 keeps user text in session_message.data and assistant parts in
  // session_part.data; interleave them by message seq and part ordinal.
  const partQuery =
    `SELECT sm.id AS message_id, 'text' AS type, json_extract(sm.data, '$.text') AS text, NULL AS tool, sm.seq AS seq, 0 AS ord
     FROM session_message sm
     WHERE sm.session_id = '${sessionId}' AND sm.type = 'user'
     UNION ALL
     SELECT sp.message_id AS message_id, sp.type AS type, json_extract(sp.data, '$.text') AS text, json_extract(sp.data, '$.name') AS tool, sm.seq AS seq, sp.ordinal AS ord
     FROM session_part sp JOIN session_message sm ON sm.id = sp.message_id
     WHERE sp.session_id = '${sessionId}' AND sm.type = 'assistant'
     ORDER BY seq, ord`;
  const messages = await runSqliteJson(messageQuery) as MessageRow[];
  const parts = await runSqliteJson(partQuery) as PartRow[];
  return { messages, parts };
}

// --- Pure parser (tested directly) ---

export function parseRows(
  messages: MessageRow[],
  parts: PartRow[],
): ParseResult {
  const roleByMessageId = new Map<string, string>();
  for (const m of messages) {
    roleByMessageId.set(m.id, m.role);
  }
  const user: string[] = [];
  const assistant: string[] = [];
  const toolCounts = new Map<string, number>();
  for (const p of parts) {
    const role = roleByMessageId.get(p.message_id);
    if (p.type === "text" && p.text) {
      if (role === "user") user.push(p.text);
      else if (role === "assistant") assistant.push(p.text);
    } else if (p.type === "tool" && p.tool) {
      toolCounts.set(p.tool, (toolCounts.get(p.tool) ?? 0) + 1);
    }
  }
  return { user, assistant, toolCounts };
}

// parseRows keeps user and assistant text apart; proposals need the order to
// tell which assistant question a user line answers.
export function turnsFromRows(
  messages: MessageRow[],
  parts: PartRow[],
): Turn[] {
  const roleByMessageId = new Map(messages.map((m) => [m.id, m.role]));
  const turns: Turn[] = [];
  for (const p of parts) {
    if (p.type !== "text" || !p.text) continue;
    const role = roleByMessageId.get(p.message_id);
    if (role === "user" && !isNoise(p.text)) {
      turns.push({ role: "user", text: p.text });
    } else if (role === "assistant") {
      turns.push({ role: "assistant", text: p.text });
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

export function formatToolSummary(
  toolCounts: Map<string, number>,
): string {
  return [...toolCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, count]) => `${name}: ${count}`)
    .join(", ");
}

// --- Heuristic + LLM input ---

export function heuristicSummary(parsed: ParseResult): string {
  for (const text of parsed.user) {
    if (!isNoise(text)) {
      return stripControls(text).replace(/\s+/g, " ").slice(0, 100).trimEnd();
    }
  }
  if (parsed.assistant.length > 0) {
    return stripControls(parsed.assistant[0]).replace(/\s+/g, " ").slice(0, 100)
      .trimEnd();
  }
  const tools = formatToolSummary(parsed.toolCounts);
  if (tools) return `${tools} を使用`;
  return "";
}

export function buildLLMInput(parsed: ParseResult): string {
  return composeLLMInput(
    parsed.user.filter((t) => !isNoise(t)).map(stripControls),
    parsed.assistant.map(stripControls),
  );
}

export function countUserMessages(parsed: ParseResult): number {
  return parsed.user.filter((t) => !isNoise(t)).length;
}

export function countToolUses(parsed: ParseResult): number {
  let count = 0;
  for (const n of parsed.toolCounts.values()) count += n;
  return count;
}

// --- Main ---

async function main(): Promise<void> {
  await rotateLog();

  const stdinData = await text(process.stdin);
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdinData);
  } catch {
    await log(`ERROR: failed to parse stdin JSON len=${stdinData.length}`);
    return;
  }
  const hookData = validateHookData(parsed);
  if (!hookData) {
    await log("ERROR: invalid hook data");
    return;
  }

  const sessionId = hookData.session_id;
  // An id starts with its creation time, and its first 8 characters change only
  // every 17 minutes or so: sessions started together would share one entry.
  const sessionShort = sessionId.slice(-8);
  const cwd = hookData.cwd ?? process.cwd();
  await log(`START: session=${sessionShort} cwd=${cwd}`);

  let rows: { messages: MessageRow[]; parts: PartRow[] };
  try {
    rows = await getRowsForSession(sessionId);
  } catch (e) {
    await log(`SKIP: cannot read SQLite: ${e}`);
    return;
  }

  const dailyPath = dailyNotePath();
  try {
    await stat(dailyPath);
  } catch {
    await log(`SKIP: daily note not found: ${dailyPath}`);
    return;
  }

  const parsedRows = parseRows(rows.messages, rows.parts);

  const userCount = countUserMessages(parsedRows);
  if (isThrowawaySession(userCount, countToolUses(parsedRows))) {
    await log(`SKIP: throwaway session (userCount=${userCount})`);
    return;
  }

  const repoName = await repoNameFor(cwd);
  const vocab = proposeVocab({
    agent: "opencode",
    sessionId,
    cwd,
    repo: repoName,
    turns: turnsFromRows(rows.messages, rows.parts),
  });
  let publication: Promise<SummaryTicket | null> | undefined;
  try {
    const heuristic = heuristicSummary(parsedRows);
    if (!heuristic) {
      await log("SKIP: no summary extractable");
      return;
    }

    const timestamp = nowTimestamp();
    const statePath = debounceStatePath("opencode", sessionShort);

    const dailyContent = readFileSync(dailyPath, "utf8");
    const hasExistingEntry = dailyContent.includes(`/${sessionShort})`);
    const runLLM = shouldRunLLM(statePath, userCount);

    if (!runLLM && hasExistingEntry) {
      await log(`DEBOUNCE: skip (userCount=${userCount}, entry exists)`);
      return;
    }

    const heuristicLine = `- ${timestamp} - \`(${repoName}/${sessionShort})\` ${
      escapeObsidianSyntax(heuristic)
    }`;
    if (insertPlaceholderEntry(dailyPath, sessionShort, heuristicLine)) {
      await log(`HEURISTIC: ${heuristicLine}`);
    }

    if (!runLLM) {
      await log(`DEBOUNCE: skip LLM (userCount=${userCount}, no new messages)`);
      return;
    }

    const condensed = buildLLMInput(parsedRows);
    await log(
      `LLM: calling claude -p (haiku) (userCount=${userCount}, condensed=${condensed.length} chars)`,
    );
    publication = beginSummaryPublication({
      homeDir: process.env.HOME ?? "",
      agent: "opencode",
      sessionId,
    }, log).catch(() => null);
    const llmResult = await callClaude(
      condensed,
      "opencode",
      { onStderr: (msg) => log(`LLM ERROR: ${msg}`) },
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
    saveDebounceState(statePath, userCount);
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
