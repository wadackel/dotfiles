---
name: diagnose
description: Diagnosis loop for hard bugs and performance regressions. Use when the user says "diagnose"/"debug this", or reports something broken/throwing/failing/slow.
---

# Diagnosing Bugs

Find the proven root cause of a hard bug or performance regression, lock it down with a regression test at the right seam, and leave no debug residue.

## Redact secrets first

Before showing commands, outputs, or captured artifacts, replace every secret with `<REDACTED>`. Keep credentials in env vars instead of inline arguments, and quote only the lines that carry signal from captures that contain auth headers. If redacted output is not enough to diagnose, say so and ask the user.

## Reproduce before hypothesizing

Jumping straight from code reading to a fix is the main failure mode for hard bugs. Before editing production code, build and run a single fast, deterministic, **red-capable** command—one that exercises the real bug path and fails on the user's exact reported symptom (not a nearby error), so it goes green only when the bug is fixed.

- Pick the tightest seam that reproduces the symptom: a failing test, CLI/HTTP invocation, headless browser script, captured trace replay, `git bisect run`, or differential run (old vs new). Tighten slow or noisy loops before iterating.
- **Non-deterministic bugs**: raise the reproduction rate until it is debuggable (repeat 100×, parallelize, add stress, narrow timing windows).
- **Performance regressions**: measure a baseline first (timing harness, profiler, query plan) before proposing or testing fixes, then bisect or isolate the dominant bottleneck.
- **When you cannot reproduce**: stop rather than guessing. List what you tried and ask the user for environment access, a redacted artifact (HAR, logs, trace, recording), or permission to add temporary instrumentation.

## Isolate and verify the root cause

- Minimize the repro when the input or call chain is large: shrinking to load-bearing elements narrows the hypothesis space and produces a clean regression test.
- Test falsifiable predictions one variable at a time. Prefer a debugger/REPL or targeted boundary probes over dumping everything; tag every temporary debug log with a unique prefix (e.g., `[DEBUG-a4f2]`) so cleanup is a single grep.
- When multiple plausible causes remain and the user is in the loop, share your short ranked hypotheses and their distinguishing predictions before deep instrumentation—their domain context often rules options out immediately.

## Fix, regression test, and cleanup

- Add the regression test at a **real seam**—one that exercises the actual call-site bug pattern, fails without the fix, and passes with it. If no real seam exists without faking the bug mechanism, report that architectural gap as a finding instead of writing a shallow test.
- Apply the fix, confirm the regression test passes, and re-run the original un-minimized repro once.
- Before finishing, remove all `[DEBUG-...]` logs and throwaway scripts (`rg` the prefix) and state the proven root cause in the report and commit/PR message so future debuggers do not repeat the investigation.
