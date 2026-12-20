# Platform Specifications for Agent Skills

Checked on 2026-12-20 against [Claude Code Skills](https://code.claude.com/docs/en/skills), [Codex Skills](https://developers.openai.com/codex/skills), [Agent Skills Spec](https://agentskills.io/specification), and local Antigravity (`agy`) customization docs. Re-check live docs when relying on exact limits or changing frontmatter.

## Context and Listing Budgets

| Part | In context | Platform limits |
|---|---|---|
| `name` + `description` (+ `when_to_use`) | Session start listing (for model-invocable skills) | **Claude Code**: all entries share 1% of the context window (`skillListingBudgetFraction`, raised to `0.05` in this repo's `settings.json`); each entry is cut at 1,536 chars; least-invoked skills drop descriptions first on overflow. **Codex (0.176.0+)**: omits `description` from the initial skill listing by default and budgets 2% of context (8,000 chars if unknown; configurable via `skills.max_context_tokens`) for names and paths. **Open spec**: `description` max 1,024 chars. **agy**: progressive disclosure of names and descriptions via `.agents/skills/*/SKILL.md` |
| `SKILL.md` body | From invocation until compaction or session end | **Open spec / Claude**: keep under 500 lines. **Claude Code post-compaction**: re-attaches the first 5,000 tokens of each invoked skill, 25,000 tokens total, most recent first — put core invariants near the top |
| `references/`, `scripts/`, `assets/` | Only when opened or executed | Zero baseline context cost until used |

## Invocation Control

| Who invokes | Frontmatter / config | Listing behavior |
|---|---|---|
| User only (side effects, high cost, explicit timing) | `disable-model-invocation: true`; for Codex also `policy.allow_implicit_invocation: false` in `agents/openai.yaml` | Excluded from model's context; short line shown in `/` menu |
| Model only (background knowledge) | `user-invocable: false` | Routing text only; hidden from `/` menu |
| Both (default) | Neither flag set | Routing text + `/` menu |

## Frontmatter Fields and Portability

- **`name`**: lowercase letters, digits, single hyphens, up to 64 chars, matching directory name (`SKILL.md` frontmatter opening `---` must be line 1). Unparseable YAML still loads the skill with an empty description — validate frontmatter YAML (or run `claude plugin validate <dir>` if packaged as a plugin with `.claude-plugin/plugin.json`).
- **Portable core (Agent Skills spec / Codex / agy)**: `name`, `description`, `license`, `compatibility`, `metadata`, `allowed-tools`. Codex reads `name` and `description` from `SKILL.md` and UI/policy metadata from `agents/openai.yaml`.
- **Claude Code extensions**: `when_to_use` (appended to `description` toward the 1,536-char cap), `argument-hint`, `arguments`, `disallowed-tools`, `model`, `effort`, `context: fork`, `agent`, `background`, `hooks`, `paths` (globs that reveal the skill in the listing once matching files are read, without loading its body), `shell` (`bash` | `powershell`).
- **Formatting traps**:
  - Write `[arg]`, not `<arg>`: Claude Code renders angle brackets in `description`/`when_to_use` as `&lt;` / `&gt;`.
  - Do not write literal `$ARGUMENTS` or shell-injection syntax (`` !`command` ``) in prose: Claude Code expands substitutions on load (`$ARGUMENTS` turns empty; `` !`...` `` runs or fails under Bash restrictions).

## Maintenance Commands

- `/skill-doctor` (Claude Code): inspects unused skills and listing context cost.
- `/doctor prompt-audit` (Claude Code): flags instructions written for older models.
