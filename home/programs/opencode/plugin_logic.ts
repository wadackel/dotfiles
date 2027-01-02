// Pure logic of the opencode plugin (plugin/index.ts, plugin/tui.ts).
//
// The pane state is computed from what the TUI holds now, not from the order
// of its events: resuming a session, switching to another one and reconnecting
// to the server then give the same state as having watched it all along.

import {
  backgroundKind,
  backgroundSummary,
} from "../tmux/shared/background-shells.ts";
import {
  ALL_PANE_OPTIONS_FOR_OPENCODE,
  maskPrompt,
  type Op,
  SESSION_ID_RE,
  TOOL_ERROR_MAX_CHARS,
  TOOL_SUBJECT_MAX_CHARS,
  truncate,
} from "../tmux/shared/pane-shared.ts";

// --- Pane state ---

/** The fields read here of an opencode session message. */
export interface Message {
  type: string;
  text?: string;
  /** On `idle`, the marker that closes a turn. */
  outcome?: string;
  error?: { message?: string };
  time?: { created?: number; completed?: number };
  content?: readonly {
    type: string;
    name?: string;
    state?: { status?: string };
  }[];
}

export interface SessionView {
  running: boolean;
  permissions: number;
  forms: number;
  messages: readonly Message[];
}

/** The fields read here of an opencode background job. */
export interface Job {
  id: string;
  kind: string;
  status: string;
}

export interface PaneView {
  /** Root of the session on screen; undefined on the home screen. */
  sessionId?: string;
  cwd?: string;
  /** The root session first, then its subagents. */
  sessions: readonly SessionView[];
  /** The background work of those sessions. */
  jobs: readonly Job[];
  /** The jobs that are servers left running for the user. */
  servers: ReadonlySet<string>;
  /** Questions that belong to no session, such as an MCP server's. */
  globalForms: number;
  /** The tabs this window has shown and that are not on screen now. */
  otherTabs: readonly { busy: boolean; attention: boolean }[];
}

export type PaneOptions = Partial<
  Record<(typeof ALL_PANE_OPTIONS_FOR_OPENCODE)[number], string>
>;

function failure(messages: readonly Message[]): string | undefined {
  // Messages such as a model switch can follow the marker of a failed turn.
  const last = messages.findLast((m) => m.type === "idle" || m.type === "user");
  if (last?.type !== "idle" || last.outcome !== "failed") return undefined;
  return truncate(last.error?.message?.trim() || "error", TOOL_ERROR_MAX_CHARS);
}

function statusOf(
  view: PaneView,
): { status: string; reason?: string; background?: string } {
  const { sessions, otherTabs } = view;
  // opencode reports a session as running while it waits for an answer, and
  // shows a subagent's request in the parent's window.
  if (sessions.some((s) => s.permissions > 0)) {
    return { status: "waiting", reason: "permission" };
  }
  if (view.globalForms > 0 || sessions.some((s) => s.forms > 0)) {
    return { status: "waiting", reason: "question" };
  }
  if (otherTabs.some((t) => t.attention)) {
    return { status: "waiting", reason: "another tab" };
  }
  if (sessions.some((s) => s.running)) return { status: "running" };
  const reason = failure(sessions[0]?.messages ?? []);
  if (reason) return { status: "error", reason };
  // opencode ends the turn while such a job runs and starts the next one by
  // itself when the job ends, so there is nothing for the user to do yet.
  const background = backgroundSummary(
    view.jobs
      .filter((j) => j.status === "running" && !view.servers.has(j.id))
      .map((j) => backgroundKind(j.kind)),
  );
  if (background) return { status: "running", background };
  return { status: otherTabs.some((t) => t.busy) ? "running" : "idle" };
}

function lastToolIn(
  messages: readonly Message[],
  statuses: readonly string[],
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const tool = messages[i].content?.findLast((part) =>
      part.type === "tool" && statuses.includes(part.state?.status ?? "")
    );
    if (tool?.name) return truncate(tool.name, TOOL_SUBJECT_MAX_CHARS);
  }
  return undefined;
}

function currentTool(sessions: readonly SessionView[]): string | undefined {
  for (const { running, messages } of sessions) {
    if (!running) continue;
    // A tool cut off in an earlier turn can keep its running status.
    const turn = messages.slice(
      messages.findLastIndex((m) => m.type === "idle") + 1,
    );
    const tool = lastToolIn(turn, ["running", "streaming"]);
    if (tool) return tool;
  }
  return undefined;
}

function seconds(ms: number | undefined): string | undefined {
  return ms === undefined ? undefined : String(Math.floor(ms / 1000));
}

export function paneOptions(view: PaneView): PaneOptions {
  const { status, reason, background } = statusOf(view);
  const options: PaneOptions = {
    "@pane_agent": "opencode",
    "@pane_status": status,
    "@pane_wait_reason": reason,
    "@pane_cwd": view.cwd,
    "@pane_background": background,
  };
  if (!view.sessionId || !SESSION_ID_RE.test(view.sessionId)) return options;

  const messages = view.sessions[0]?.messages ?? [];
  const prompt = messages.findLast((m) => m.type === "user");
  const activity = view.sessions.flatMap((s) => {
    const time = s.messages.at(-1)?.time;
    return time?.completed ?? time?.created ?? [];
  });
  return {
    ...options,
    "@pane_session_id": view.sessionId,
    "@pane_prompt": maskPrompt(prompt?.text) || undefined,
    "@pane_started_at": seconds(prompt?.time?.created),
    "@pane_last_activity_at": seconds(
      activity.length > 0 ? Math.max(...activity) : undefined,
    ),
    "@pane_current_tool": currentTool(view.sessions),
    "@pane_last_tool": lastToolIn(messages, ["completed", "error"]),
  };
}

/** What turns `written` into `next`; every key when nothing is written yet. */
export function diffOps(
  written: PaneOptions | undefined,
  next: PaneOptions,
): Op[] {
  return ALL_PANE_OPTIONS_FOR_OPENCODE.flatMap((key): Op[] => {
    const value = next[key];
    if (written && written[key] === value) return [];
    return [
      value === undefined
        ? { kind: "unset", key }
        : { kind: "set", key, value },
    ];
  });
}

// --- Background servers ---

// A server opens its port some time after it starts, often after the turn that
// started it has ended.
const SERVER_CHECK_MS = 5000;

/**
 * Tells which background shells are servers, from what earlier checks found.
 * It starts the next check without waiting for it, so that a slow `lsof`
 * never holds up the pane state.
 */
export function serverWatch(
  findServers: (pids: readonly number[]) => Promise<readonly number[]>,
  now: () => number = Date.now,
): (shells: readonly { id: string; pid?: number }[]) => ReadonlySet<string> {
  const servers = new Set<string>();
  let checked = new Set<string>();
  let checkedAt = -Infinity;
  let checking = false;
  return (shells) => {
    const open = shells.flatMap(({ id, pid }) =>
      pid === undefined || servers.has(id) ? [] : [{ id, pid }]
    );
    const due = now() - checkedAt >= SERVER_CHECK_MS ||
      open.some(({ id }) => !checked.has(id));
    if (checking || open.length === 0 || !due) return servers;
    checking = true;
    checked = new Set(open.map(({ id }) => id));
    findServers(open.map(({ pid }) => pid))
      .then((pids) => {
        for (const { id, pid } of open) if (pids.includes(pid)) servers.add(id);
      })
      .catch(() => {})
      .finally(() => {
        checkedAt = now();
        checking = false;
      });
    return servers;
  };
}

// --- Memo ---

/**
 * The `opencode run` and `acp` clients a session may belong to, from
 * `LC_ALL=C ps -o pid=,tty=,lstart=,args=`. ps drops the quotes, so a prompt
 * can look like an option: a doubtful client is listed, never left out.
 */
export function runClients(
  ps: string,
  session: { id: string; agent?: string; createdMs: number },
): { pid: number; hasTerminal: boolean }[] {
  return ps.split("\n").flatMap((line) => {
    const m = line.match(
      /^\s*(\d+)\s+(\S+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)\s+(?:\S*\/)?(?:opencode|\.opencode-wrapped)(\s.*)$/,
    );
    if (!m) return [];
    const [, pid, tty, started, args] = m;
    const words = args.trim().split(/\s+/);
    if (!words.includes("run") && !words.includes("acp")) return [];
    // A fork copies the agent but is listed only under the id it came from.
    const resumes = words.some((w) =>
      ["-c", "--continue", "--fork"].includes(w) || w.includes(session.id)
    );
    const creates = Date.parse(started) <= session.createdMs &&
      words.some((w, i) =>
        w === `--agent=${session.agent}` ||
        (w === "--agent" && words[i + 1] === session.agent)
      );
    // The TUI sets an agent on the sessions it creates, these clients do not.
    if (session.agent !== undefined && !resumes && !creates) return [];
    return [{ pid: Number(pid), hasTerminal: !tty.startsWith("?") }];
  });
}

// --- Skills ---

/** The skill a prompt opens with: `do` in "@do fix it". */
export function leadingSkill(
  text: string,
  skillIds: readonly string[],
): string | undefined {
  const id = text.match(/^\s*@([\w-]+(?::[\w-]+)*)(?![\w./-])/)?.[1];
  return id !== undefined && skillIds.includes(id) ? id : undefined;
}

// --- Vocabulary ---

// The context hook runs on every model call; the vocabulary digest only
// changes between sessions, so it is built once per session.
export async function vocabDigestFor(
  cache: Map<string, Promise<string>>,
  sessionID: string | undefined,
  vocabDigestEnv: string | undefined,
  build: () => Promise<string>,
): Promise<string> {
  if (vocabDigestEnv === "off") return "";
  const key = sessionID ?? "";
  let text = cache.get(key);
  if (text === undefined) {
    text = build();
    cache.set(key, text);
  }
  return await text;
}
