#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null

// Writes agy's account quota to the agent-usage files Agentower's Usage card
// reads, one file per quota group. agy-pane-status.ts starts it detached at
// each Stop: `agy -p "/usage"` takes about five seconds, and agy would wait on
// a hook whose child kept its stdout.
//
// Not a custom statusLine, which Claude's writer uses: it would take over agy's
// own status line. The headless /usage command reports both quota groups and
// makes no model call (`num_turns: 0`).

import { spawn } from "node:child_process";
import { mkdir, stat, utimes, writeFile } from "node:fs/promises";
import {
  type AgentUsage,
  type UsageAgent,
  usageDir,
  type UsageWindow,
  writeAgentUsage,
} from "../../tmux/shared/agent-usage.ts";

// Bucket ids rather than group names: the names are prose ("Claude and GPT
// models") and read like copy that could be reworded.
const GROUP_BY_ID_PREFIX: [string, UsageAgent][] = [
  ["gemini-", "agy-gemini"],
  ["3p-", "agy-claude"],
];

const LABEL_BY_WINDOW: Record<string, string> = { "5h": "5h", weekly: "7d" };
const LABEL_ORDER = ["5h", "7d"];

// Several panes stopping together, or a turn of a few seconds, would otherwise
// start one /usage request each.
const MIN_INTERVAL_SEC = 60;
const FETCH_TIMEOUT_MS = 30_000;

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function windowFrom(bucket: Json): UsageWindow | null {
  const label = LABEL_BY_WINDOW[String(bucket.window)];
  const remaining = bucket.remaining_fraction;
  const resetMs = Date.parse(String(bucket.reset_time));
  // agy omits remaining_fraction when it has no figure; reading that as 0 or
  // 100 % used would both be inventions.
  if (!label || typeof remaining !== "number" || !Number.isFinite(remaining)) {
    return null;
  }
  if (!Number.isFinite(resetMs)) return null;
  const used = Math.round((1 - remaining) * 100);
  return {
    label,
    usedPct: Math.min(100, Math.max(0, used)),
    resetsAt: Math.floor(resetMs / 1000),
  };
}

// The output of `agy -p "/usage" --output-format json`, as agy 1.5.21 prints it.
export interface GroupUsage extends AgentUsage {
  agent: UsageAgent;
}

export function parseAgyUsage(raw: string, nowSec: number): GroupUsage[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!isObject(parsed) || parsed.status !== "SUCCESS") return [];
  const command = parsed.command;
  const data = isObject(command) ? command.data : null;
  const groups = isObject(data) && Array.isArray(data.groups)
    ? data.groups
    : [];
  const byAgent = new Map<UsageAgent, UsageWindow[]>();
  for (const group of groups) {
    if (!isObject(group) || !Array.isArray(group.buckets)) continue;
    for (const bucket of group.buckets) {
      if (!isObject(bucket)) continue;
      const id = String(bucket.id);
      const agent = GROUP_BY_ID_PREFIX.find(([p]) => id.startsWith(p))?.[1];
      const w = windowFrom(bucket);
      if (!agent || !w) continue;
      const list = byAgent.get(agent) ?? [];
      if (!list.some((x) => x.label === w.label)) list.push(w);
      byAgent.set(agent, list);
    }
  }
  return [...byAgent].map(([agent, windows]) => ({
    agent,
    updatedAt: nowSec,
    windows: windows.sort((a, b) =>
      LABEL_ORDER.indexOf(a.label) - LABEL_ORDER.indexOf(b.label)
    ),
  }));
}

// Claims the next fetch by touching a stamp, so a second run inside the
// interval sees a fresh mtime and leaves.
async function claimFetch(home: string, nowMs: number): Promise<boolean> {
  const stamp = `${usageDir(home)}/agy.fetch`;
  try {
    const info = await stat(stamp);
    if (nowMs - info.mtimeMs < MIN_INTERVAL_SEC * 1000) return false;
    await utimes(stamp, nowMs / 1000, nowMs / 1000);
  } catch {
    await mkdir(usageDir(home), { recursive: true });
    await writeFile(stamp, "");
  }
  return true;
}

// spawn rather than run() (proc.ts): a hung request has to be killed, and
// run() takes no timeout.
function fetchUsage(home: string): Promise<string | null> {
  // Without TMUX_PANE the child's own hooks leave the pane alone: its
  // SessionStart would otherwise reset the row of the agy that started this.
  const env = { ...process.env };
  delete env.TMUX;
  delete env.TMUX_PANE;
  return new Promise((resolve) => {
    const child = spawn("agy", ["-p", "/usage", "--output-format", "json"], {
      cwd: home,
      env,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: FETCH_TIMEOUT_MS,
    });
    const out: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.on("error", () => resolve(null));
    child.on(
      "close",
      (code) =>
        resolve(code === 0 ? Buffer.concat(out).toString("utf8") : null),
    );
  });
}

async function main(): Promise<void> {
  const home = process.env.HOME;
  if (!home) return;
  try {
    if (!(await claimFetch(home, Date.now()))) return;
    const raw = await fetchUsage(home);
    if (raw === null) return;
    const nowSec = Math.floor(Date.now() / 1000);
    for (const usage of parseAgyUsage(raw, nowSec)) {
      await writeAgentUsage(home, usage.agent, usage);
    }
  } catch {
    // No reader for this process's errors; the next Stop retries.
  }
}

if (import.meta.main) {
  await main();
}
