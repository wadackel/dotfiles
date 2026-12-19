// How `--next` / `--prev` (step.ts) reach the sidebars that follow a client.
// Each sidebar with a client to follow registers its pid as an empty file under
// `followers/`; a step writes the client and the pane it moved to into
// `step-last`, then sends every registered pid SIGURG, so the sidebar of that
// client applies the pane without asking tmux. Listing the processes with
// `ps -A` cost about 12 ms a press and the extra `list-clients` another 8.

import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { readdir, rename, unlink, writeFile } from "node:fs/promises";

function baseDir(): string | null {
  const home = process.env.HOME;
  return home ? `${home}/.cache/agentower` : null;
}

// Removed on a normal exit. A pid left by a sidebar that was killed is
// dropped by the next step whose signal fails; if the pid was reused first,
// that process gets a SIGURG, whose default action is to ignore it.
export function registerFollower(): void {
  const base = baseDir();
  if (!base) return;
  const path = `${base}/followers/${process.pid}`;
  try {
    mkdirSync(`${base}/followers`, { recursive: true });
    writeFileSync(path, "");
  } catch {
    return;
  }
  process.on("exit", () => {
    try {
      unlinkSync(path);
    } catch {
      // already gone
    }
  });
}

// The pane the last step moved `clientTty` to, or null when the last step
// moved another client (or the file cannot be read): the caller then asks
// tmux, as two windows stepping at once can overwrite each other's line.
export function steppedPaneFor(clientTty: string): string | null {
  const base = baseDir();
  if (!base) return null;
  try {
    const [tty, pane] = readFileSync(`${base}/step-last`, "utf8").split(" ");
    return tty === clientTty && pane ? pane : null;
  } catch {
    return null;
  }
}

export async function nudgeFollowers(
  clientTty: string,
  pane: string,
): Promise<void> {
  const base = baseDir();
  if (!base) return;
  let pids: string[];
  try {
    pids = await readdir(`${base}/followers`);
  } catch {
    return;
  }
  if (pids.length === 0) return;
  // Renamed into place so a sidebar never reads a half-written line.
  const tmp = `${base}/step-last.${process.pid}`;
  try {
    await writeFile(tmp, `${clientTty} ${pane}`);
    await rename(tmp, `${base}/step-last`);
  } catch {
    // the sidebars fall back to asking tmux
  }
  for (const pid of pids) {
    try {
      process.kill(Number(pid), "SIGURG");
    } catch {
      await unlink(`${base}/followers/${pid}`).catch(() => {});
    }
  }
}
