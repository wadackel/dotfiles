---
name: agentower-verify
description: >-
  Runs e2e tests for Agentower, the tmux prefix+e AI agent popup
  (home/programs/tmux/agentower/agentower-main.ts) in an isolated tmux server sandbox.
  Use proactively after any change to agentower-main.ts, agentower.tsx, restore.ts, agentower_e2e_harness.ts,
  or agentower_e2e_test.ts — even if the user doesn't explicitly ask for
  verification, run at least once to catch regressions before the user
  tries Agentower. Also use when asked to "verify Agentower",
  "Agentower動作確認", "Agentower e2e", "Agentower を検証して",
  "Agentower のテスト", or "agentower-verify".
allowed-tools: Bash(*agentower-verify.ts*)
---

# agentower-verify

Verify Agentower end-to-end against a fresh isolated tmux server.
Runs every scenario in
`home/programs/tmux/agentower/agentower_e2e_test.ts`, and writes a machine-readable
JSON result to stdout.

## Quick Start

```bash
.claude/skills/agentower-verify/agentower-verify.ts
```

## Workflow

### Step 1: Run the script

```bash
.claude/skills/agentower-verify/agentower-verify.ts
```

The script is self-contained. It:

1. Runs `agentower_e2e_test.ts` under `bun test` with a per-test timeout of
   60 seconds, or six times `AGENTOWER_E2E_TIMEOUT_MS` when that is larger.
2. Parses the report from stderr: the ` N pass` / ` N fail` summary, and one
   `(fail)` line per failed scenario. A count of failures that differs between
   the two, or a missing summary, is reported in `errors` and makes `ok` false.
3. Emits a single JSON object on stdout.

### Step 2: Read the JSON result

Success example (illustrative — treat `ok` as the verdict, not any specific
number):

```json
{
  "check": "agentower-e2e",
  "ok": true,
  "scenarios": {
    "passed": 37,
    "failed": 0,
    "names_failed": []
  },
  "elapsed_ms": 20502,
  "errors": []
}
```

Failure example:

```json
{
  "check": "agentower-e2e",
  "ok": false,
  "scenarios": {
    "passed": 36,
    "failed": 1,
    "names_failed": ["S3: navigation (Down/Up/jk moves the pointer)"]
  },
  "elapsed_ms": 21104,
  "errors": ["see stderr for full test output"]
}
```

### Step 3: Interpret

- `ok: true` — every scenario passed. Report to user: "agentower-verify: all scenarios pass (N/N)."
- `ok: false` — at least one scenario failed. Share the `names_failed` list with the user, then read the test's stderr output (the skill prints it under the JSON) to diagnose.
- Exit code follows `ok`: 0 when all pass, 1 otherwise.

### Step 4: Fix and re-run

If failures are in your current change, fix and re-run this skill. Do not
claim Agentower changes are complete while `ok: false`.

## Scope

This skill only exercises:

- agentower.tsx's live rendering + key handling inside a spawned tmux pane
- restore.ts's `--snapshot` and `--restore` against a second isolated server
- select-window / select-pane side-effects, and switch-client against real attached clients (S64, S67, S128, the `--next` / `--prev` steps of S125)
- Escape-driven clean exit

It does NOT cover:

- Agentower's unit-level pure helpers (those live in `agentower_test.ts`)
- popup-session.sh (tested through direct launch, not popup)
- visual regression / ANSI diff (out of scope by design)

## Timing

Runtime varies with the machine and the scenario count. A run that produces no new scenario output for a long stretch
indicates a hung scenario.

Override the per-wait timeout via env var if a slow environment trips
false timeouts:

```bash
AGENTOWER_E2E_TIMEOUT_MS=10000 .claude/skills/agentower-verify/agentower-verify.ts
```
