// Startup phase marks for agentower-bench.ts, which matches on the mark names
// verbatim and reads them from stderr.

import { writeSync } from "node:fs";

const TRACE_ENABLED = (process.env.AGENTOWER_TRACE ?? "") !== "";

// The first time of each timestamp mark, kept with tracing off too so that
// startupLogLine can report them; the `-us` duration marks are not kept.
const firstMarks = new Map<string, number>();

// `value` carries a duration instead of a timestamp; agentower-bench.ts knows
// which marks are which. Omitted, the mark is the milliseconds since process
// start, which keeps marks comparable across builds that import this module at
// different points in their graph.
export function trace(mark: string, value?: number): void {
  const at = value ?? performance.now();
  if (value === undefined && !firstMarks.has(mark)) firstMarks.set(mark, at);
  if (!TRACE_ENABLED) return;
  try {
    writeSync(2, `AGT ${mark} ${Math.round(at)}\n`);
  } catch {
    // stderr closed under the popup; a lost mark must not take the frame down
  }
}

// One line of the popup's startup log: the wall time, then `mark=ms` for each
// mark in `names` that was hit, in milliseconds since process start.
export function startupLogLine(names: string[], extra: string[] = []): string {
  const fields = names.flatMap((name) => {
    const at = firstMarks.get(name);
    return at === undefined ? [] : [`${name}=${Math.round(at)}`];
  });
  return [new Date().toISOString(), ...fields, ...extra].join(" ") + "\n";
}
