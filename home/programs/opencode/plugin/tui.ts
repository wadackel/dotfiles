// opencode v2 TUI plugin: writes the @pane_* options Agentower reads. Only the
// TUI process belongs to a tmux pane; the server behind it, where index.ts
// runs, is shared by every window.

import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { run } from "../../agents/lib/proc.ts";
import { isEmbedded } from "../../tmux/shared/agent-presence.ts";
import { findServers } from "../../tmux/shared/background-shells.ts";
import {
  ALL_PANE_OPTIONS_FOR_AGY,
  ALL_PANE_OPTIONS_FOR_CLAUDE,
  ALL_PANE_OPTIONS_FOR_CODEX,
  chainSetArgs,
  unsetOps,
} from "../../tmux/shared/pane-shared.ts";
import { processTableParents } from "../../tmux/shared/pane-writer-io.ts";
import {
  diffOps,
  type Job,
  type Message,
  type PaneOptions,
  paneOptions,
  type PaneView,
  serverWatch,
} from "../plugin_logic.ts";

// Polled because switching sessions raises no event. Each round reads the
// TUI's memory, and tmux runs only when an option changed.
const POLL_MS = 250;

const OTHER_AGENTS_KEYS = [
  ...new Set<string>([
    ...ALL_PANE_OPTIONS_FOR_CLAUDE,
    ...ALL_PANE_OPTIONS_FOR_CODEX,
    ...ALL_PANE_OPTIONS_FOR_AGY,
  ]),
];

interface Location {
  directory: string;
}

/** The parts used here of `Context` in `@opencode/plugin/tui`. */
interface Context {
  location?: Location;
  ui: {
    router: { current(): { type: string; sessionID?: string } };
    tabs: {
      enabled(): boolean;
      list(): readonly {
        sessionID: string;
        active: boolean;
        busy: boolean;
        attention: boolean;
      }[];
    };
  };
  data: {
    session: {
      get(id: string): { location: Location } | undefined;
      root(id: string): string;
      family(id: string): readonly string[];
      status(id: string): "idle" | "running";
      permission: { list(id: string): readonly unknown[] | undefined };
      form: {
        list(id: string, at?: Location): readonly unknown[] | undefined;
      };
      message: { list(id: string): readonly Message[] | undefined };
    };
    /** Jobs of the session and its subagents. */
    job: { list(id: string): readonly (Job & { shellID?: string })[] };
    shell: { get(id: string): { pid?: number } | undefined };
  };
}

function readView(
  { location, ui, data: { session, job, shell } }: Context,
  shownHere: Set<string>,
  serversAmong: ReturnType<typeof serverWatch>,
): PaneView {
  const route = ui.router.current();
  // `opencode --continue` shows the id "dummy" until it has found the session.
  const sessionId =
    route.type === "session" && route.sessionID && route.sessionID !== "dummy"
      ? session.root(route.sessionID)
      : undefined;
  if (sessionId) shownHere.add(sessionId);
  const at = (sessionId && session.get(sessionId)?.location) || location;
  const ids = sessionId
    ? new Set([sessionId, ...session.family(sessionId)])
    : [];
  const jobs = sessionId ? job.list(sessionId) : [];
  return {
    sessionId,
    cwd: at?.directory,
    sessions: [...ids].map((id) => ({
      running: session.status(id) === "running",
      permissions: session.permission.list(id)?.length ?? 0,
      forms: session.form.list(id)?.length ?? 0,
      messages: session.message.list(id) ?? [],
    })),
    jobs,
    servers: serversAmong(
      jobs.flatMap(({ id, shellID }) =>
        shellID ? [{ id, pid: shell.get(shellID)?.pid }] : []
      ),
    ),
    globalForms: session.form.list("global", at)?.length ?? 0,
    // Every window of a directory lists the same tabs, also those only another
    // window works in.
    otherTabs: ui.tabs.enabled()
      ? ui.tabs.list().filter((t) => !t.active && shownHere.has(t.sessionID))
      : [],
  };
}

export default {
  id: "agentower.tui",
  async setup(ctx: Context) {
    const pane = process.env.TMUX_PANE;
    if (!pane || !/^%\d+$/.test(pane)) return;
    if (await isEmbedded(process.pid, processTableParents())) return;

    // An agent that died in this pane leaves keys opencode never sets.
    await run("tmux", chainSetArgs(pane, unsetOps(OTHER_AGENTS_KEYS)))
      .catch(() => {});

    const shownHere = new Set<string>();
    const serversAmong = serverWatch(findServers);
    let written: PaneOptions | undefined;
    let writing: Promise<void> | undefined;
    let warned = false;
    let resumed = 0;

    async function update(target: string): Promise<void> {
      const startedAt = resumed;
      try {
        const next = paneOptions(readView(ctx, shownHere, serversAmong));
        const ops = diffOps(written, next);
        if (ops.length === 0) return;
        const { code, stderr } = await run("tmux", chainSetArgs(target, ops));
        if (code !== 0) throw new Error(stderr.trim());
        if (startedAt === resumed) written = next;
      } catch (e) {
        if (!warned) console.warn(`agentower: pane state not written: ${e}`);
        warned = true;
      }
    }
    const tick = () => {
      writing ??= update(pane).finally(() => writing = undefined);
    };
    const timer = setInterval(tick, POLL_MS);
    // Another agent can run in this pane, and clear it, while opencode is
    // suspended with ctrl+z.
    const resume = () => {
      resumed++;
      written = undefined;
    };
    process.on("SIGCONT", resume);
    tick();

    return async () => {
      clearInterval(timer);
      process.off("SIGCONT", resume);
      // opencode waits for this without a limit of its own.
      await Promise.race([writing, sleep(1000, undefined, { ref: false })]);
      // The process can exit right after this, so the write must not outlive it.
      spawnSync("tmux", chainSetArgs(pane, diffOps(undefined, {})), {
        stdio: "ignore",
        timeout: 2000,
      });
    };
  },
};
