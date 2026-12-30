# AGENTS.md

A declarative macOS environment: Nix, nix-darwin and home-manager, one flake, two profiles. [README.md](README.md) has the layout, setup, dependency updates and rollback. These notes hold what the files do not show.

## Working here

- Work and commit directly on `main`. Do not create or switch to another branch unless the user asks for one, even when asked to commit while on `main`; here that overrides both the harness default of branching first and the global rule to branch for an unrelated fix. A worktree under `.claude/worktrees/` is the one exception; run `bun install --frozen-lockfile` in it first.
- Shipping default: a finished change is committed and pushed to `main` without asking.
- `home/programs/agents/scripts/check.ts` runs the types, every unit test and `nix flake check`, about 20 seconds, printing only what failed. A push to `main` runs it on the pushed commit and stops when it fails; run it before committing to find out sooner.
- Apply a change to a `*.nix` file yourself, with the profile of this machine (`whoami`), and check that it took effect. The other profile sets another username and hostname.
  - `wadackel`: `sudo -n darwin-rebuild switch --flake .#private`. No other `sudo` command runs without a password.
  - `tsuyoshi.wada`: `sudo` needs the user's Touch ID or password, so ask them to run `sudo darwin-rebuild switch --flake .#work`.
- A config file linked with `dotfiles.linkHere` is live once saved, with no switch.
- A workflow commits `flake.lock` to `main` every day: `git pull --rebase` before touching it.

## Nix

- Nix sees only files Git tracks: `git add` a new file before evaluating. A script that Nix copies to the store needs `chmod +x` on the file itself; `git update-index --chmod=+x` changes only the index.
- `home.file` with `recursive = true` links file by file, so a new file needs a switch. Linking the whole directory does not.

## Scripts on Bun

- The shebang is `#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null`, and its flags are a trust boundary: a plain `bun script.ts` runs the `preload` of a `bunfig.toml` in the current directory and loads the `.env` there, and hooks, skills and the Agentower popup run inside whatever repository is being worked on. Start a script by its path so that the shebang applies, pass the same flags wherever `bun` is named, and build a binary with `--no-compile-autoload-bunfig --no-compile-autoload-dotenv`.
- Write against `node:*` and web standards, not `Bun.*`, and import from `bun:test` only what `node:test` also exports, so the runtime stays replaceable. `home/programs/opencode/plugin.ts` runs inside opencode's own Bun and is outside the type check.
- One root `package.json` serves every script, also one started through a symlink such as `~/.claude/scripts/`. Add a package with `bun add --exact <name>`, or `bunx jsr add <@scope/name>` for JSR and then drop the `^` it writes. An activation step that runs a script names the one in `~/dotfiles`, since a store copy has no `node_modules`.
- Run a command with `run()` in `home/programs/agents/lib/proc.ts`.
- Tests run in one process and in UTC, so restore the working directory, `process.env` and signal handlers in `finally`.

## Traps

- launchd and a macOS notification click run with `PATH=/usr/bin:/bin:/usr/sbin:/sbin`: name every Nix command there by absolute path, `bun` included.
- `\;` inside an argument of tmux's `if-shell` is a literal, not a separator. Put it at the top level of the binding: `bind-key h if-shell -F c1 'cmd1' \; if-shell -F c2 'cmd2'`.
- A running tmux server keeps the environment it started with, so a changed `home.sessionVariables` reaches new panes only after `tmux set-environment -g VAR value`. Reload the config itself with `TMUX="" tmux source-file ~/.config/tmux/tmux.conf`.

## Subsystem notes

Claude Code loads the `AGENTS.md` of a directory when it reads a file there with its Read tool. Codex, and anyone reading through a shell, has to open it before changing files in:

- `home/programs/claude/`: Claude Code settings, hooks, permission rules, agents, the global instructions
- `home/programs/agents/scripts/`: config-lint, vocab, abr, vendored skills sync
- `home/programs/tmux/agentower/`: the Agentower popup and sidebar

A skill that several agents share lives in `home/programs/agents/skills/`, with a symlink in each agent's public root (`home/programs/claude/skills/`, `home/programs/codex/skills/`). Those roots are linked whole, so a new skill needs no Nix change.
