# Agentower

Notes for `home/programs/tmux/agentower/`: the tmux `prefix+e` popup, and the WezTerm sidebar (`--sidebar`), that list the Claude Code, Codex, opencode and Antigravity CLI (`agy`) panes and jump to one. Older records call it the tmux picker.

These notes hold what one source file does not show. Why a piece of code is the way it is stands in its comments, so read those before changing it, and put a new reason there rather than here. What the keys and the screens do is pinned by the scenarios of `agentower_e2e_test.ts` (`S<number>`), many of them choices the user made: when a change breaks one the request did not name, ask before updating the scenario.

## After a change

1. Run `.claude/skills/agentower-verify/agentower-verify.ts`: the e2e suite in an isolated tmux server. `AGENTOWER_E2E_BIN=<path>` runs it on a compiled binary, the only way to check the shipped artifact, and the only check that reaches a broken `restore.ts` there.
2. Run `home/programs/tmux/agentower/build.ts`, which replaces the binary `prefix+e` and the sidebar run. No `darwin-rebuild` is needed. `--out <dir>` builds elsewhere.

The work is not done while the suite fails, or on source-mode output alone.

- Everything Agentower shows is English, in mockups shown to the user too, whatever language the conversation is in: a label approved there is built as written.
- A difference between popup and sidebar is a field of `Surface` (`surface.ts`), and a key is an entry of `KEYMAP` (`keymap.ts`). The types and `surface_test.tsx` refuse most other ways; testing an unrelated `Surface` field to tell the two apart gets past them, so give the difference its own field.

## What works together

| Part | Files |
|---|---|
| Pane state | One writer per agent sets the `@pane_*` options `pane_row.ts` reads: `claude/scripts/claude-pane-status.ts`, `codex/scripts/codex-pane-status.ts`, `antigravity/scripts/agy-pane-status.ts`, `opencode/plugin/tui.ts`, under `home/programs/` |
| Popup | `config/tmux.conf` (`bind-key e`) passes the pane and the client that pressed the key |
| Sidebar | `home/programs/wezterm/wezterm.lua` starts it outside tmux, names the client it follows (`AGENTOWER_CLIENT_TTY`), and takes the focus back after a jump |
| Cmd+] / Cmd+[ | `wezterm.lua` sends a user key, `tmux.conf` binds it to `--next` / `--prev` (`step.ts`), and `followers.ts` tells the sidebars |
| Task line | The four memo scripts, through `home/programs/agents/memo/summary-publisher.ts` and `summary-cache.ts` |
| `#123` links | `issue_links.ts` and `pr_status.ts` follow the same rule as the `ghref:` handler of `wezterm.lua` |
| Snapshot | `launchd.agents.agentower-snapshot` in `../default.nix` runs `--snapshot` every minute, logging to `~/Library/Logs/agentower-snapshot.log` |

## Traps

- Name the tmux client in every command that moves one (`-c`). Without it tmux picks the most recently active client, which can be another window's.
- `@pane_agent` is the only filter for what is an agent pane. Do not add process detection beside it: `~/.local/bin/agentower-doctor.ts` is the diagnostic for a pane missing from the list. It labels an agy pane `SUSPECT_MISSING_FLAG` until its first prompt, which is expected.
- `pane_current_path` comes before `@pane_cwd`, which follows every `cd` of the agent into scratch directories. In the e2e, a scenario that needs the two apart sets `startDir`.
- The memo scripts wait for `summary-publisher.ts` only after their daily-note and debounce writes. Awaiting it earlier widens the window in which two runs generate the same summary.
- `git status` on the free windows runs in directories the user may only have entered. Its flags close `core.fsmonitor`, not a `filter.<name>.clean` in that repository's config.
- A row drawn past the list's height lands on the next one, and Ctrl+L cannot repaint that away.

## Restore

**Never send `y` to `--restore` on the real server from a session inside it**: its `kill-server` ends that session. The e2e uses `setupInner`, a second server on a socket of its own, whose comments say what keeps it apart.

The status hooks of a real Codex run in a shared daemon that looks only at `-L default`, so a Codex on any other server is never registered.

## Measuring

`agentower-bench.ts --after <binary> [--before <binary>] [--pretty]` measures startup, input and frames; `agentower-bench-baseline.md` holds earlier numbers, which move with the machine, so read the before/after pair. It stays out of `permissions.allow` because it runs whatever path it is given. Each popup also appends its own timings to `~/Library/Logs/agentower-startup.log`, for an open that was slow once.
