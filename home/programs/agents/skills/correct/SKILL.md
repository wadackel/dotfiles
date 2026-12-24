---
name: correct
description: "Keeps a mistake that has happened before from recurring, and cuts the tokens an agent wasted in a session: finds where it happened, then fixes it with architecture, types and checks, tests, or written rules last. Use when a fix or correction shows the mistake happened before, when asked to prevent one, or when asked about a session's wasted tokens."
---

# Correct

The operator keeps correcting agents in this repo for the same mistakes. Change the repo so the next agent can't make them.

Assume every contributor is an agent that sees only the files it opened, copies the nearest example, and takes the shortest path that compiles. Design the repo so a change that looks right from one file is right for the whole repo.

## Find live mistake classes

Read past agent sessions, full path git history for affected areas (not just a shallow commit window), reverts, review comments, issues, agent instruction files, and workaround comments. Group mistakes into classes, then filter and rank before designing fixes:

- **Count by independent incident or change unit, not raw hits.** Fourteen review rounds on one PR are one unit, not fourteen. Separate unmitigated harm (escapes to `main`, regressions, operator hours lost) from catches an existing gate already stopped before landing. Rank by unmitigated harm and recurrence, not raw frequency.
- **Verify each class is still live on `HEAD`.** Read the current code and checks before treating a historical class as open. Close classes already mitigated on `HEAD` (or with zero recent recurrence) as verified no-ops instead of proposing fixes.
- A live class counts once it has recurred across two or more independent incidents; report a single-incident mistake separately only when its harm justifies action.

## Diagnose and falsify before proposing

Never propose a fix straight from history summaries. Before recommending a class, diagnose the mechanism on `HEAD` and try to falsify your own proposal with a read-only probe or scratch check. Run scratch probes in a temporary directory outside the repository (and clean up anything temporary) so stray files do not pollute repository config discovery or tests.

| Proposed tier | What must be verified on `HEAD` / past commits before recommending |
|---|---|
| Architecture / golden path | Trace the real root cause (not a symptom band-aid), check what tools/commands the repo already owns, and verify whether a paired single-source sync/helper command is needed alongside any check. |
| Lint / CI check / hook | Count actual hits on `HEAD` (existing noise / false-positive blast radius) and confirm it catches at least one real past bug or live hole on `HEAD`; verify every API, config key, or hook input field exists. |
| Test / generated test | Confirm it catches real past failure(s) without relying on speculation, and check runtime against the repo's test budget. If a generator misses held-out bugs or blows the budget, drop or replace it. |
| Written rule / prose | Verify no existing rule already says the same thing (if one is already ignored, prose is a repeat failure—escalate or drop). |

If a probe fails or exposes high noise, drop, narrow, or redesign the proposal before replying, and report what the probe showed.

**Boundaries and portability:** Never hardcode operator-specific setup (personal IPs, VPN/Tailscale addresses, personal hardware quirks) into a shared repository. Prefer repo-self-contained fixes over global dotfiles or machine-level config; list genuinely cross-repo harness issues in a separate section. Never downgrade an architectural fix solely for perceived effort—present the real architectural option alongside any smaller fallback.

## Wasted tokens in one session

When the operator asks about the tokens an agent wasted in one session (rather than recurring mistakes across history), open `references/token-waste.md` and follow it instead of mining repository history.

## Fix each class at the highest level that works

1. **Eliminate it with architecture.** Give each piece of state one owner and each task one supported way (including a single golden-path command when manual sync/copy causes drift). Hide internals so the wrong import fails. Replace hand-synced lists with one source of truth. Delete old ways and dead code an agent would copy.
2. **Enforce it with types so the bad state can't be written.** If bad code still compiles, add a lint (preferring the repo's own custom lint engine/plugin when it has one) or CI check whose error names the file, type, or function to use instead. If the pattern is already common, fail only when a change adds more.
3. **Test the behavior.** Fix or delete any test that still passes when the behavior it checks breaks, or that fails when only the internals change.
4. **Write docs or agent rules last, only for judgment calls.** Nothing fails when an agent skips them.

## Proposal quality contrast

- **Avoid (unverified history-summary proposal):**
  - Ranks "18 review comments on feature X" above "3 bugs escaped to `main`" without noticing 12 of the 18 came from one PR's review loop.
  - Proposes "ban `JSON.parse` with a lint rule" or "add a randomized fuzz test (~20s)" without running a quick grep/probe on `HEAD` (which would have shown 80 legitimate call sites or 0/4 past bugs caught).
  - Proposes a CI check for drifted generated artifacts without checking why contributors edited the manifest by hand or providing a single command that updates both together.
- **Aim for (grounded, spike-verified proposal):**
  - States current behavior on `HEAD` in plain terms (no unexplained jargon), the diagnosed root cause, independent incidents (escapes vs catches), the concrete mechanism, and what the pre-proposal probe actually measured (hit counts, repro on a real past commit or live hole, runtime).
  - Matches delivery to size (direct commit for a small verified fix; Issue or `/spec` for a large multi-part redesign) and closes with verified no-ops and dropped candidates whose spikes failed.

## Propose, deliver, and keep the record

Reply in the conversation's language. Present all ranked live classes up front so the operator can approve, batch, or route them at once, then apply approved items one commit each (or file an Issue / hand off to `/spec` for large redesigns).

When committing a fix, prove the new check fails on a real past mistake, run the same command locally and in CI, and record the class, generalized evidence (no transcript quotes, no names from other repos), chosen level, and why a higher level didn't work in the commit message. Exceptions go on the offending line with a reason, an expiry date, and a human's approval. Drop a written rule once its mistake can't happen. If the operator declined a fix before, note when and why.
