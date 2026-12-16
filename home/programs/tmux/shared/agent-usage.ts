// Cross-session rate-limit usage SSOT. Written by statusline.sh (Claude, via
// jq), codex-pane-status.ts (Codex) and agy-usage.ts (Antigravity CLI, one file
// per quota group), read by the tmux Agentower to render its Usage card.
//
// Unlike pane-shared.ts, this module is not Web-standard-only — file I/O is
// its whole point, and the opencode plugin does not import it (opencode has no
// rolling-window limits, so it is not covered here).

import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";

// --- Schema ---

// Each id is a file; agy keeps a separate quota per model group, so it owns two.
export const USAGE_AGENTS = [
  "claude",
  "codex",
  "agy-gemini",
  "agy-claude",
] as const;

export type UsageAgent = (typeof USAGE_AGENTS)[number];

// The id doubles as the filename, where a space would be a hazard in every
// shell that touches the state dir; the card shows this instead.
export function usageAgentLabel(agent: UsageAgent): string {
  return agent.replace("-", " ");
}

export interface UsageWindow {
  label: string;
  usedPct: number;
  resetsAt: number;
}

export interface AgentUsage {
  agent: string;
  updatedAt: number;
  windows: UsageWindow[];
}

// --- Freshness ---

// A 5h window advances ~1% every 3 minutes, so anything coarser than this is
// old enough that showing the number without a caveat would mislead.
export const STALE_AFTER_SEC = 15 * 60;

export function isWindowExpired(w: UsageWindow, nowSec: number): boolean {
  return w.resetsAt <= nowSec;
}

export function isUsageStale(usage: AgentUsage, nowSec: number): boolean {
  return nowSec - usage.updatedAt >= STALE_AFTER_SEC;
}

// An agent whose every window has reset has nothing current to say: it was
// last used before the longest window began, or, for an agy group that was
// never used, its server reports the epoch as the reset time.
export function hasLiveWindow(usage: AgentUsage, nowSec: number): boolean {
  return usage.windows.some((w) => !isWindowExpired(w, nowSec));
}

// --- Normalization ---

// Codex reports window sizes in minutes rather than naming them, so its writer
// maps them here. The Claude side names its windows already and spells the same
// two labels directly into its jq expression — keeping the vocabulary in one
// place would mean giving bash a way to call TypeScript.
export function labelFromWindowMinutes(minutes: number): string {
  if (minutes === 300) return "5h";
  if (minutes === 10080) return "7d";
  return `${minutes}m`;
}

// --- Paths ---

// XDG_STATE_HOME is deliberately not consulted: statusline.sh writes the Claude
// file to this fixed path with jq, and a writer and a reader that resolved the
// variable differently would silently miss each other.
export function usageDir(homeDir: string): string {
  return `${homeDir}/.local/state/agent-usage`;
}

export function usageFilePath(homeDir: string, agent: UsageAgent): string {
  return `${usageDir(homeDir)}/${agent}.json`;
}

// --- Read ---

// The label reaches the terminal verbatim, so a stray newline in it would make
// the footer two rows tall and break the layout arithmetic that reserves
// exactly one. Percentages outside 0–100 are equally untrustworthy: Agentower
// would happily render "412%". Exported so writers can screen a derived label
// before emitting it — a rejection here costs the whole file, not one window.
export const USAGE_LABEL_RE = /^[0-9a-z]{1,8}$/;

// Both writers emit a few hundred bytes and at most two windows. The ceilings
// exist for what Agentower does on the read side: it re-reads on every tick,
// where readFile against a FIFO would hang the frame forever and a bloated
// windows array would be re-tokenized once a second.
const MAX_USAGE_BYTES = 64 * 1024;
const MAX_WINDOWS = 8;

function isUsageWindow(v: unknown): v is UsageWindow {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const w = v as Record<string, unknown>;
  return typeof w.label === "string" && USAGE_LABEL_RE.test(w.label) &&
    typeof w.usedPct === "number" && Number.isFinite(w.usedPct) &&
    w.usedPct >= 0 && w.usedPct <= 100 &&
    typeof w.resetsAt === "number" && Number.isFinite(w.resetsAt);
}

function isAgentUsage(v: unknown): v is AgentUsage {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const u = v as Record<string, unknown>;
  if (typeof u.agent !== "string") return false;
  if (typeof u.updatedAt !== "number" || !Number.isFinite(u.updatedAt)) {
    return false;
  }
  return Array.isArray(u.windows) && u.windows.length <= MAX_WINDOWS &&
    u.windows.every(isUsageWindow);
}

// Never throws: Agentower calls this inside a tick whose single try block also
// guards the pane refresh, so an exception here would stall the whole list.
export async function readAgentUsage(
  homeDir: string,
  agent: UsageAgent,
): Promise<AgentUsage | null> {
  try {
    const path = usageFilePath(homeDir, agent);
    // stat before read: readFile on a FIFO never returns, and Agentower
    // awaits this before its first frame.
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_USAGE_BYTES) return null;
    const raw: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!isAgentUsage(raw)) return null;
    // A body that disagrees with its own filename would render the wrong label
    // in the footer — two "codex" segments, say. Neither side is trustworthy
    // enough to pick a winner, so treat the file as corrupt.
    return raw.agent === agent ? raw : null;
  } catch {
    return null;
  }
}

// --- Write ---

// The temp file goes next to the target rather than under os.tmpdir(): rename
// is only atomic within one filesystem. The pid suffix keeps concurrent
// writers — several Codex hooks, several Claude statusline renders — from
// truncating each other's temp before the rename lands.
// Exported so both properties are testable without racing an actual write.
export function usageTempPath(
  homeDir: string,
  agent: UsageAgent,
  pid: number,
): string {
  return `${usageFilePath(homeDir, agent)}.${pid}.tmp`;
}

export async function writeAgentUsage(
  homeDir: string,
  agent: UsageAgent,
  usage: AgentUsage,
): Promise<void> {
  const temp = usageTempPath(homeDir, agent, process.pid);
  await mkdir(usageDir(homeDir), { recursive: true });
  try {
    await writeFile(temp, `${JSON.stringify(usage)}\n`);
    await rename(temp, usageFilePath(homeDir, agent));
  } catch (e) {
    // The sole caller swallows write failures, so a leftover temp would sit in
    // the state dir unnoticed until a pid happened to repeat.
    await rm(temp).catch(() => {});
    throw e;
  }
}
