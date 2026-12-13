# Codex CLI integration

This module keeps the Codex CLI configuration close to the Claude Code workflow
used in this dotfiles repo.

## Development workflows

| Work | Entry point |
|---|---|
| Small, well-defined changes | Native Plan mode |
| Proofs of concept | `$spec`, then Goal with explicit acceptance and stopping conditions |

## Implemented parity

- `codex-pane-status.ts`: writes Codex lifecycle state to tmux `@pane_*` options
  so Agentower (`prefix+e`) can show Codex panes next to Claude and opencode
  panes. It also writes best-effort diagnostics to
  `~/.codex/logs/codex-pane-status.log`.
- `codex-hook-log.ts`: records sanitized hook payloads to
  `~/.codex/logs/hooks.jsonl`. This is intentionally observational: it does not
  block, rewrite, or approve anything.
- `codex-notify.ts`: manages Codex completion notifications declaratively and
  restores tmux/WezTerm activation behavior where tmux context is available.
  Debug with `~/.codex/scripts/codex-notify.ts debug`.
- `codex-memo.ts`: records Codex Stop summaries to the Obsidian daily note,
  first with a fast heuristic placeholder and then with a best-effort
  `claude -p` (Haiku) refinement when it completes within the hook budget. Debug with
  `~/.codex/logs/codex-memo.log`.

## Deferred parity

- Bash policy blocking: needs empirical confirmation that Codex hook output can
  reliably block tool execution in the same way Claude `PreToolUse` can.
