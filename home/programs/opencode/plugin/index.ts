// opencode v2 server plugin: attaches the skill a prompt opens with, adds the
// vocabulary digest to each model request, and starts the memo worker when a
// root session's turn ends. The pane state belongs to tui.ts.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../../agents/lib/proc.ts";
import { isEmbedded } from "../../tmux/shared/agent-presence.ts";
import { processTableParents } from "../../tmux/shared/pane-writer-io.ts";
import { leadingSkill, runClients, vocabDigestFor } from "../plugin_logic.ts";

interface Registration {
  dispose(): Promise<void>;
}

interface Session {
  parentID?: string;
  agent?: string;
  time: { created: number; archived?: number };
  location: { directory: string };
}

/** The parts used here of `Context` in `@opencode/plugin`. */
interface Context {
  location: { directory: string };
  skill: { list(): Promise<{ data: readonly { id: string }[] }> };
  session: {
    get(input: { sessionID: string }): Promise<Session>;
    hook(
      name: "prompt",
      callback: (event: {
        sessionID: string;
        prompt: { text: string; skills?: { id: string }[] };
      }) => Promise<void>,
    ): Promise<Registration>;
    hook(
      name: "context",
      callback: (event: {
        sessionID: string;
        system: { type: "text"; text: string }[];
      }) => Promise<void>,
    ): Promise<Registration>;
    hook(
      name: "experimental.idle",
      callback: (event: { sessionID: string }) => Promise<void>,
    ): Promise<Registration>;
  };
}

const MEMO_WORKER = fileURLToPath(
  new URL("../scripts/opencode-memo.ts", import.meta.url),
);

function buildVocabDigest(cwd: string): Promise<string> {
  return new Promise((resolve) => {
    if (!process.env.HOME) return resolve("");
    // The model call waits for this, so a stuck git or a slow vault read costs
    // at most the timeout, then no vocabulary.
    const child = spawn(
      `${process.env.HOME}/.agents/scripts/vocab.ts`,
      ["digest", "--cwd", cwd],
      { stdio: ["ignore", "pipe", "ignore"], timeout: 5000 },
    );
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => out += chunk);
    child.on("error", () => resolve(""));
    child.on("close", (code) => resolve(code === 0 ? out.trim() : ""));
  });
}

// The server is shared and outlives whoever started it, so its own ancestors
// say nothing about a session; the `opencode run` client that waits for the
// turn does. In doubt the answer is no: a summary sends the session to a model
// and writes it into the vault.
async function askedByUser(
  sessionID: string,
  session: Session,
): Promise<boolean> {
  const { code, stdout } = await run(
    "ps",
    ["-A", "-ww", "-o", "pid=,tty=,lstart=,args="],
    { env: { LC_ALL: "C" } },
  );
  if (code !== 0) return false;
  const clients = runClients(stdout, {
    id: sessionID,
    agent: session.agent,
    createdMs: session.time.created,
  });
  const parents = processTableParents();
  const own = await Promise.all(
    clients.map(async ({ pid, hasTerminal }) =>
      hasTerminal && await parents(pid) !== null &&
      !await isEmbedded(pid, parents)
    ),
  );
  return own.every(Boolean);
}

function spawnMemoWorker(sessionID: string, cwd: string): void {
  const child = spawn(MEMO_WORKER, [], { stdio: ["pipe", "ignore", "ignore"] });
  child.on("error", (e) => {
    console.warn(`opencode-memo: spawn failed: ${e}`);
  });
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify({ session_id: sessionID, cwd }));
  child.unref();
}

function bunOnPath(): boolean {
  return (process.env.PATH ?? "").split(":")
    .some((dir) => dir && existsSync(join(dir, "bun")));
}

export default {
  id: "agentower",
  async setup(ctx: Context) {
    if (!bunOnPath()) {
      console.warn(
        "opencode-memo: `bun` not on PATH; the memo worker and the vocabulary digest cannot start.",
      );
    }

    const digests = new Map<string, Promise<string>>();
    // Whether the user asked for the turn under way. Looked up at each model
    // call, as a killed client is gone by the end of the turn, and a no stands
    // until then.
    const byUser = new Map<string, Promise<boolean>>();
    const lookUp = async (
      sessionID: string,
      earlier: Promise<boolean> | undefined,
    ): Promise<boolean> => {
      try {
        if (earlier && !await earlier) return false;
        const session = await ctx.session.get({ sessionID });
        // opencode archives the sessions it runs for itself.
        if (session.parentID || session.time.archived) return false;
        return await askedByUser(sessionID, session);
      } catch (e) {
        console.warn(`opencode-memo: skipped: ${e}`);
        return false;
      }
    };
    const registrations = [
      // opencode attaches a skill only when it is picked from the popup. Typed
      // through or pasted, `@do` stays plain text and nothing says so.
      await ctx.session.hook("prompt", async ({ sessionID, prompt }) => {
        if (!/^\s*@/.test(prompt.text)) return;
        try {
          const { data } = await ctx.skill.list();
          const id = leadingSkill(prompt.text, data.map((skill) => skill.id));
          const picked = prompt.skills ?? [];
          if (!id || picked.some((skill) => skill.id === id)) return;
          // A parent's prompt can quote the user's, and the skill is theirs.
          if ((await ctx.session.get({ sessionID })).parentID) return;
          prompt.skills = [{ id }, ...picked];
        } catch (e) {
          console.warn(`opencode-skill: not attached: ${e}`);
        }
      }),
      await ctx.session.hook("context", async (event) => {
        const { sessionID } = event;
        byUser.set(sessionID, lookUp(sessionID, byUser.get(sessionID)));
        const text = await vocabDigestFor(
          digests,
          sessionID,
          process.env.VOCAB_DIGEST,
          () => buildVocabDigest(ctx.location.directory),
        );
        if (text) event.system.push({ type: "text", text });
      }),
      await ctx.session.hook("experimental.idle", async ({ sessionID }) => {
        const asked = byUser.get(sessionID);
        byUser.delete(sessionID);
        if (!await asked) return;
        try {
          const { location } = await ctx.session.get({ sessionID });
          spawnMemoWorker(sessionID, location.directory);
        } catch (e) {
          console.warn(`opencode-memo: skipped: ${e}`);
        }
      }),
    ];
    return async () => {
      for (const registration of registrations) {
        // Unloading after the server stopped is harmless.
        await registration.dispose().catch(() => {});
      }
    };
  },
};
