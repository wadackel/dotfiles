// The panes as tmux has them now, for the paths that run without the App:
// `--next` / `--prev` (step.ts) and `--end` (end_session.ts). No ink here.

import { run } from "../../agents/lib/proc.ts";
import {
  PANE_SNAPSHOT_FORMAT,
  type PaneSnapshot,
  parsePaneSnapshot,
} from "./pane_row.ts";

// -u: under run-shell the locale is whatever the server started with, and a
// client without UTF-8 rewrites the \x1f separators to `_`.
export async function tmux(args: string[]): Promise<string> {
  const { code, stdout, stderr } = await run("tmux", ["-u", ...args]);
  if (code !== 0) throw new Error(`tmux ${args[0]}: ${stderr.trim()}`);
  return stdout;
}

export async function readSnapshots(): Promise<PaneSnapshot[]> {
  return (await tmux(["list-panes", "-a", "-F", PANE_SNAPSHOT_FORMAT]))
    .split("\n")
    .flatMap((line) => {
      const snapshot = parsePaneSnapshot(line);
      return snapshot ? [snapshot] : [];
    });
}
