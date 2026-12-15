#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null
// Reorders one session's windows (prefix+S): repository windows first, by
// repository name, owner, main checkout before its worktrees; every other
// window (outside a repository, or named by hand) after them, as it was.
import { homedir } from "node:os";
import { run } from "../../agents/lib/proc.ts";
import { type Place, placeOf } from "./window-name.ts";

/** A window and its first pane's place; no place when named by hand. */
export type SortWindow = { id: string; place?: Place };

const collator = new Intl.Collator("en", {
  numeric: true,
  sensitivity: "base",
});

function compareRepos(a: Place, b: Place): number {
  return collator.compare(a.label, b.label) ||
    collator.compare(a.parent, b.parent) ||
    collator.compare(a.root ?? "", b.root ?? "") ||
    Number(a.worktree !== undefined) - Number(b.worktree !== undefined) ||
    collator.compare(a.worktree ?? "", b.worktree ?? "");
}

/** Window ids in the order they should end up; the sort is stable. */
export function sortedOrder(windows: SortWindow[]): string[] {
  const repos = windows.filter((w) => w.place?.root !== undefined);
  const rest = windows.filter((w) => w.place?.root === undefined);
  repos.sort((a, b) => compareRepos(a.place!, b.place!));
  return [...repos, ...rest].map((w) => w.id);
}

/** Pairs to swap, in turn, to take `current` to `target`. */
export function swapSteps(
  current: string[],
  target: string[],
): [string, string][] {
  const order = [...current];
  const steps: [string, string][] = [];
  target.forEach((id, i) => {
    if (order[i] === id) return;
    const j = order.indexOf(id);
    steps.push([id, order[i]]);
    [order[i], order[j]] = [order[j], order[i]];
  });
  return steps;
}

const SEP = "\x1f";

async function main(session: string | undefined): Promise<void> {
  if (!session) throw new Error("usage: window-sort.ts <session>");
  const listed = await run("tmux", [
    "list-panes",
    "-s",
    "-t",
    session,
    "-f",
    "#{==:#{pane_index},#{pane-base-index}}",
    "-F",
    [
      "#{window_index}",
      "#{window_id}",
      "#{window_active}#{window_last_flag}",
      "#{automatic-rename}",
      "#{pane_current_path}",
    ].join(SEP),
  ]);
  if (listed.code !== 0) {
    throw new Error(`tmux list-panes: ${listed.stderr.trim()}`);
  }
  const rows = listed.stdout.split("\n").filter(Boolean)
    .map((line) => line.split(SEP))
    .sort(([a], [b]) => Number(a) - Number(b));

  const home = homedir();
  const windows: SortWindow[] = await Promise.all(
    rows.map(async ([, id, , auto, path]) => ({
      id,
      place: auto === "1" ? await placeOf(path, home) : undefined,
    })),
  );
  const current = windows.map((w) => w.id);
  const steps = swapSteps(current, sortedOrder(windows));
  if (steps.length === 0) return;

  // The session's current and last window are slots, and a swap puts another
  // window in the slot (-d even selects the moved one), so both are picked
  // again by id: last first, so the current one pushes it back as last.
  const flagged = (at: number) => rows.find((row) => row[2][at] === "1")?.[1];
  const reselect = [flagged(1), flagged(0)].filter((id) => id !== undefined);
  const args = [
    ...steps.map(([a, b]) => ["swap-window", "-s", a, "-t", b]),
    ...reselect.map((id) => ["select-window", "-t", id]),
  ].flatMap((command, i) => i > 0 ? [";", ...command] : command);
  const swapped = await run("tmux", args);
  if (swapped.code !== 0) {
    throw new Error(`tmux swap-window: ${swapped.stderr.trim()}`);
  }
}

if (import.meta.main) await main(process.argv[2]);
