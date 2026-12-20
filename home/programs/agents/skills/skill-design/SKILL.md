---
name: skill-design
description: Design, improve, slim down, or review an agent skill (SKILL.md, frontmatter, description, triggers, references, scripts) for Claude Code, Codex, or agy. Use before changing or evaluating any skill.
---

# Skill Design

Conventions for writing, reviewing, and slimming agent skills across Claude Code, Codex, and agy. Where each skill lives is in `AGENTS.md` ("Skills layout").

## Core Principles

**Pass goals, constraints, verification, and reasons—not recipes.** Frontier models already plan, search, and verify their work. Step-by-step procedures, stage checklists, reply templates, and repeated safety rituals are scaffolding for older models that become hobbles on newer ones: they inflate cost, trigger over-verification, and force rigid compliance where judgment belongs. Fix an exact sequence only where order cannot vary (destructive ops, auth flows, strings a script parses). Cut choreography, not `Why`: a rule carrying its reason extends to cases it did not list, while compressing out the reason makes the constraint fragile.

**Prune what lost its reason—never strip live invariants.** Skills rot by accretion as past fixes pile into manuals. When reviewing or improving a skill, remove scaffolding whose reason no longer holds (because current models handle it unaided or a script/hook enforces every path the agent can take—a script validating its own writes does not stop the agent's `Read` tool from opening a forbidden path). Before deleting any guard or detail, check what fails without it: keep environment/path/privacy boundaries, external parser/script contracts, and failure guards whose trigger still exists, and replace an opposing premise rather than stacking another rule on top.

**Start from real material, not memory or generic knowledge.** A skill earns its context cost only on what the model would not do unaided: the user's preferences, repository conventions, tool/environment gotchas, and failures observed in real transcripts. Leave out generic engineering advice. Before creating or restructuring a skill, inspect past transcripts, git history, the Obsidian vault, and primary domain sources rather than guessing from memory.

**Choose the mechanism by how the behavior fails.**
- *Must hold every time* -> **script or hook**, not prose. Written prohibitions fail under pressure; deterministic guards do not.
- *Wrong output shape* -> **2–3 contrasting illustrative examples**, not a negative rule (which invites negotiation) or a single template (which gets copied verbatim).
- *Skipped judgment* -> **the decision axis and its reason (`Why`)**, not an exhaustive case table or ALL-CAPS imperatives (`MUST`/`NEVER` distort effort calibration).

**Keep context light and boundaries clean.**
- A skill runs beside `CLAUDE.md` / `AGENTS.md`, output styles, and other skills; check for rules that contradict them, and point to sibling skills or tools instead of restating their flags.
- Keep `SKILL.md` focused and put core invariants near the top so they survive compaction cleanly (see `references/platform-specs.md` for Claude Code, Codex, and agy limits). Move large reference tables, schemas, and mode-specific details one level down into `references/` with explicit cues for when to open them; put deterministic mechanics into `scripts/`.
- Shared skills (`home/programs/agents/skills/`) must not rely on single-agent assumptions (Claude-only tool names like `AskUserQuestion`, Claude subagent types, or `$ARGUMENTS` / `` !`command` `` substitutions) unless scoped or abstracted.

**Keep `description` and names to pure routing.** In one or two sentences (under ~250 chars), state what the skill does and when to use it, front-loading the task and concrete domain nouns (`SKILL.md`, `terraform plan`, PR). Leave out workflow summaries (the model follows the summary instead of opening the body), internal script/implementation names, trigger-phrase lists, and unverified exclusions. Keep `name` matching the directory and every `/name` reference in the body, keep `argument-hint` when the skill takes arguments, and write `[arg]`, not `<arg>`, in `description` and `argument-hint` (Claude Code renders angle brackets as `&lt;` / `&gt;`). Note that Codex 0.176.0+ omits `description` from its initial skill listing by default, so cross-agent discovery there relies on `name` and `AGENTS.md` pointers as well.

**Verify proportionally to what changed.**
- New skills and behavioral changes need a fresh-session comparison (`claude -p` / `codex exec`) against no-skill or the previous version—reading transcripts as well as outputs—because writing context hides gaps.
- Small subtractions or wording fixes need a targeted check (live load or focused prompt), not a full multi-arm replay.
- Qualities judged by feel (tone, UI look, conversational flow) cannot be settled by synthetic replays; judge them in real use.
- Read `references/replay-pitfalls.md` before running replays, and `references/measuring-triggers.md` when fixing trigger misfires.

## Files and References

```text
skill-name/
+-- SKILL.md            # Core principles, constraints, and pointers (under 500 lines)
+-- references/         # Opened on demand, one level deep (TOC if >100 lines)
+-- scripts/            # Deterministic helpers + *_test.ts
+-- agents/openai.yaml  # Codex-only invocation policy and UI metadata
```

- Write skills in English; keep only verbatim user-facing strings (prompts, report headings, option labels) in the user's language inside backticks or code blocks.
- Read `references/platform-specs.md` when changing frontmatter, tuning context budgets, or targeting Claude Code / Codex / agy limits.
- Read `references/measuring-triggers.md` and run `scripts/measure-trigger.ts` when a description misfires or under-triggers.
- Read `references/replay-pitfalls.md` before running isolated `claude -p` A/B comparisons.
