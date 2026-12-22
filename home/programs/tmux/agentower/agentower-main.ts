#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null

// Agentower entry point. agentower.tsx holds the app and exports main(); it is
// reached through the dynamic import below rather than a static one because ES
// module evaluation is hoisted — a static `ink` import anywhere in this graph
// would run before setRawMode, and a key typed during startup would be lost.
// `--snapshot` and `--restore` leave before raw mode: launchd's minutely
// snapshot must not load ink, and the restore loads its picker on its own.
// `--fetch-prs` is the PR fetch an open Agentower starts in the background
// (pr_status.ts); it has no tty to switch. `--next` / `--prev` run from a
// tmux key binding (step.ts) and never draw. `--end` is what `x` / `X` start in
// the background (end_session.ts).

import { trace } from "./trace.ts";

trace("entry-start");

const argv = process.argv.slice(2);
if (argv.includes("--snapshot") || argv.includes("--restore")) {
  const { runRestoreCli } = await import("./restore.ts");
  process.exit(await runRestoreCli(argv));
}
if (argv.includes("--next") || argv.includes("--prev")) {
  const { runStep } = await import("./step.ts");
  process.exit(await runStep(argv));
}
if (argv.includes("--end")) {
  const { runEnd } = await import("./end_session.ts");
  process.exit(await runEnd(argv));
}
if (argv.includes("--fetch-prs")) {
  const { runPrFetch } = await import("./agentower.tsx");
  process.exit(await runPrFetch());
}

// Measured under Bun 1.4.2: with this early switch, keys sent to the tty
// before exec arrive 2 ms after ink mounts; without it they never arrive.
// ISIG is off from here on, so a Ctrl+C typed during startup is delivered to
// ink as input once it mounts rather than as a signal. Nothing is restored
// here: ink does it on unmount, and Bun itself at exit for a run that never
// mounts (the exit-2 guard), which process.exit would take past any finally.
try {
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
} catch {
  // not a tty (activation warm-up, piped stdin): nothing to switch
}
trace("raw-on");

const { main } = await import("./agentower.tsx");

try {
  await main();
  // One-shot CLI: force exit so popup closes deterministically (avoid
  // event-loop drain stall after jumpTo / Ink unmount).
  process.exit(0);
} catch (e) {
  console.error(e);
  process.exit(1);
}
