import { test } from "bun:test";
import { assertEquals, assertStringIncludes } from "@std/assert";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { run } from "../../agents/lib/proc.ts";
import {
  denialMessage,
  DO_TEMPLATE,
  GUARDED,
  hasVerdictRule,
  isReviewerAgent,
} from "./reviewer-dispatch-policy.ts";

const SCRIPT = join(import.meta.dirname, "reviewer-dispatch-policy.ts");

async function runHook(
  payload: unknown,
): Promise<{ code: number; stderr: string }> {
  const { code, stderr } = await run(SCRIPT, [], {
    stdin: JSON.stringify(payload),
  });
  return { code, stderr };
}

const READ_ONLY =
  "Read-only: run only commands that read (git diff / show / log, rg, sed -n, cat, ls); do not create, modify, or delete files.";

const RULE =
  "VERDICT: [PASS if there are no MUST_FIX and no SHOULD_FIX items (no CRITICAL and no HIGH items for the 4-tier schema), FAIL otherwise]";

test("isReviewerAgent matches the guarded reviewers", () => {
  assertEquals(GUARDED.size, 6);
  assertEquals(isReviewerAgent("breaker-reviewer"), true);
  assertEquals(isReviewerAgent("database-reviewer"), true);
  assertEquals(isReviewerAgent("cloud-architecture-reviewer"), true);
  assertEquals(isReviewerAgent("comment-reviewer"), true);
  assertEquals(isReviewerAgent("security-auditor"), true);
  assertEquals(isReviewerAgent("code-reviewer"), true);
  assertEquals(isReviewerAgent("Explore"), false);
  assertEquals(isReviewerAgent("Plan"), false);
  assertEquals(isReviewerAgent("code-simplifier"), false);
  assertEquals(isReviewerAgent(undefined), false);
});

test("isReviewerAgent leaves other workflows' reviewers alone", () => {
  // These end in -reviewer but belong to other workflows and have no template.
  assertEquals(isReviewerAgent("architect-reviewer"), false);
  // There are no language-specialist agents to guard.
  assertEquals(isReviewerAgent("rust-reviewer"), false);
  assertEquals(isReviewerAgent("typescript-reviewer"), false);
});

test("hasVerdictRule detects the rule regardless of case", () => {
  assertEquals(hasVerdictRule(RULE), true);
  assertEquals(hasVerdictRule("... fail OTHERWISE]"), true);
  assertEquals(
    hasVerdictRule("最終行に VERDICT: PASS または VERDICT: FAIL"),
    false,
  );
  assertEquals(hasVerdictRule(undefined), false);
});

test("denialMessage names the agent and points at the template", () => {
  const msg = denialMessage("database-reviewer");
  assertStringIncludes(msg, "database-reviewer");
  assertStringIncludes(msg, "do/references/reviewer-prompt.md");
  assertStringIncludes(msg, "how PASS and FAIL are decided");
});

test("blocks a reviewer dispatch missing the verdict rule", async () => {
  const { code, stderr } = await runHook({
    tool_name: "Agent",
    tool_input: {
      subagent_type: "database-reviewer",
      prompt:
        "DB 観点でレビューしてください。最終行に VERDICT: PASS または VERDICT: FAIL",
    },
  });
  assertEquals(code, 2);
  assertStringIncludes(stderr, "reviewer-dispatch-policy");
});

test("allows a reviewer dispatch carrying the verdict rule", async () => {
  const { code } = await runHook({
    tool_name: "Agent",
    tool_input: {
      subagent_type: "database-reviewer",
      prompt: `DB 観点でレビューしてください。\n\n${RULE}\n${READ_ONLY}`,
    },
  });
  assertEquals(code, 0);
});

test("allows non-reviewer subagent types", async () => {
  for (const subagent_type of ["Explore", "Plan", "code-simplifier"]) {
    const { code } = await runHook({
      tool_name: "Agent",
      tool_input: { subagent_type, prompt: "no verdict rule here" },
    });
    assertEquals(code, 0, `${subagent_type} should pass through`);
  }
});

test("ignores tools other than Agent/Task", async () => {
  const { code } = await runHook({
    tool_name: "Bash",
    tool_input: {
      subagent_type: "database-reviewer",
      prompt: "no verdict rule",
    },
  });
  assertEquals(code, 0);
});

test("lets other workflows' reviewers and former specialists through", async () => {
  for (
    const subagent_type of [
      "architect-reviewer",
      "typescript-reviewer",
    ]
  ) {
    const { code } = await runHook({
      tool_name: "Agent",
      tool_input: { subagent_type, prompt: "no verdict rule here" },
    });
    assertEquals(code, 0, `${subagent_type} should pass through`);
  }
});

test("fails open on malformed stdin", async () => {
  const out = await run(SCRIPT, [], { stdin: "not json" });
  // A guardrail must not wedge the workflow when the payload shape changes.
  assertEquals(out.code !== 2, true);
});

test("applies to the Task tool name as well", async () => {
  const { code } = await runHook({
    tool_name: "Task",
    tool_input: {
      subagent_type: "security-auditor",
      prompt: "no verdict rule",
    },
  });
  assertEquals(code, 2);
});

// --- Diff and read-only requirements (review contract only) ---

test("blocks a no-Bash reviewer dispatched without a diff", async () => {
  const { code, stderr } = await runHook({
    tool_name: "Agent",
    tool_input: {
      subagent_type: "code-reviewer",
      prompt: `Review the change.\n\n${RULE}`,
    },
  });
  assertEquals(code, 2);
  assertStringIncludes(stderr, "dispatched without a diff file path");
  assertStringIncludes(stderr, ".gate.diff");
});

test("allows a no-Bash reviewer given a .gate.diff path", async () => {
  const { code } = await runHook({
    tool_name: "Agent",
    tool_input: {
      subagent_type: "security-auditor",
      prompt: `Diff file: ~/.claude/plans/20260905T2140-x.gate.diff\n\n${RULE}`,
    },
  });
  assertEquals(code, 0);
});

test("allows any .diff or .patch path on the Diff file line, and rejects non-diff paths", async () => {
  for (
    const diffPath of [
      "/tmp/autopilot-u7/u7.gate2.diff",
      "/tmp/autopilot-u2/review.diff",
      "/tmp/autopilot-u4/diff.patch",
    ]
  ) {
    const { code, stderr } = await runHook({
      tool_name: "Agent",
      tool_input: {
        subagent_type: "code-reviewer",
        prompt: `Diff file: ${diffPath}\n\n${RULE}`,
      },
    });
    assertEquals(code, 0, `${diffPath}: ${stderr}`);
  }
  for (
    const badPrompt of [
      `Diff file: /tmp/notes.md\n\n${RULE}`,
      `See review.diff for context.\n\n${RULE}`,
    ]
  ) {
    const { code } = await runHook({
      tool_name: "Agent",
      tool_input: { subagent_type: "code-reviewer", prompt: badPrompt },
    });
    assertEquals(code, 2, `should block: ${badPrompt}`);
  }
});

test("allows a no-Bash reviewer given inline diff hunks", async () => {
  const { code } = await runHook({
    tool_name: "Agent",
    tool_input: {
      subagent_type: "comment-reviewer",
      prompt: `## Diff\n\ndiff --git a/x.ts b/x.ts\n+// a\n\n${RULE}`,
    },
  });
  assertEquals(code, 0);
});

test("blocks a Bash reviewer dispatched without the read-only sentence", async () => {
  const { code, stderr } = await runHook({
    tool_name: "Agent",
    tool_input: {
      subagent_type: "database-reviewer",
      prompt: `Diff file: ~/.claude/plans/x.gate.diff\n\n${RULE}`,
    },
  });
  assertEquals(code, 2);
  assertStringIncludes(stderr, "dispatched without the read-only sentence");
});

test("allows a diagnostic-shaped dispatch (read-only sentence plus inline fix diff)", async () => {
  const { code } = await runHook({
    tool_name: "Agent",
    tool_input: {
      subagent_type: "database-reviewer",
      prompt:
        `Fix diff: \`git diff abc..HEAD\`\n${READ_ONLY}\n\ndiff --git a/x.ts b/x.ts\n+const a = 1;\n\nVERDICT: [PASS if every previous finding is CLOSED, FAIL otherwise]`,
    },
  });
  assertEquals(code, 0);
});

test("a JSON verdict field is not the verdict rule", async () => {
  const { code, stderr } = await runHook({
    tool_name: "Agent",
    tool_input: {
      subagent_type: "code-reviewer",
      prompt: 'Return JSON: {"verdict": "PASS" | "FAIL"}',
    },
  });
  assertEquals(code, 2);
  assertStringIncludes(stderr, "without the verdict rule");
});

// The hook names files it never opens: the template path lands in a rejection
// message and the reviewer names select agent definitions. A rename that lands
// in only one place fails silently, so both are checked against the repository.
test("template path and every guarded reviewer exist in the repository", async () => {
  const repoRoot = join(import.meta.dirname, "../../../..");
  for (
    const path of [
      DO_TEMPLATE,
      DO_TEMPLATE.replace(/reviewer-prompt\.md$/, "breaker-prompt.md"),
    ]
  ) {
    await stat(
      join(repoRoot, path.replace(/^~\/\.claude\//, "home/programs/claude/")),
    );
  }
  for (const name of GUARDED) {
    await stat(join(repoRoot, `home/programs/claude/agents/${name}.md`));
  }
});

const WORKSPACE =
  "Workspace: write only inside the breaker worktree and your temp directory.";

test("breaker-reviewer needs the verdict rule and the workspace sentence, not the read-only one", async () => {
  const dispatch = (prompt: string) =>
    runHook({
      tool_name: "Agent",
      tool_input: { subagent_type: "breaker-reviewer", prompt },
    });
  assertEquals((await dispatch("break it")).code, 2);
  const noWorkspace = await dispatch(`${RULE}\n${READ_ONLY}`);
  assertEquals(noWorkspace.code, 2);
  assertStringIncludes(noWorkspace.stderr, "workspace sentence");
  assertEquals((await dispatch(`${RULE}\n${WORKSPACE}`)).code, 0);
});

test("allows labelled and markdown-formatted Diff file variants while keeping prose blocked", async () => {
  for (
    const line of [
      "Diff file (whole change): /tmp/autopilot-u1/u1.diff",
      "Diff file (only the fixes): /tmp/autopilot-u1/fix.patch",
      "Full diff: /tmp/autopilot-u1/u1.diff",
      "Check breaks nothing. Fix diff: /tmp/autopilot-u10/u10.fixes2.diff; whole change: /tmp/u10.diff",
      "**Diff file:** `/tmp/autopilot-u1/u1.diff`",
      "- Diff file: /tmp/autopilot-u1/u1.diff",
      "`Diff file: /tmp/autopilot-u1/u1.diff`",
    ]
  ) {
    const { code, stderr } = await runHook({
      tool_name: "Agent",
      tool_input: {
        subagent_type: "code-reviewer",
        prompt: `${line}\n\n${RULE}`,
      },
    });
    assertEquals(code, 0, `${line}: ${stderr}`);
  }
  for (
    const bad of [
      `Diff file: /tmp/notes.md\n\n${RULE}`,
      `See review.diff for context.\n\n${RULE}`,
    ]
  ) {
    const { code } = await runHook({
      tool_name: "Agent",
      tool_input: { subagent_type: "code-reviewer", prompt: bad },
    });
    assertEquals(code, 2, `should block: ${bad}`);
  }
});

test("reports both missing verdict rule and missing diff/read-only requirement in a single denial", async () => {
  const noBash = await runHook({
    tool_name: "Agent",
    tool_input: { subagent_type: "code-reviewer", prompt: "Re-check the fix." },
  });
  assertEquals(noBash.code, 2);
  assertStringIncludes(noBash.stderr, "without the verdict rule");
  assertStringIncludes(noBash.stderr, "without a diff file path");

  const withBash = await runHook({
    tool_name: "Agent",
    tool_input: { subagent_type: "database-reviewer", prompt: "Check migration." },
  });
  assertEquals(withBash.code, 2);
  assertStringIncludes(withBash.stderr, "without the verdict rule");
  assertStringIncludes(withBash.stderr, "without the read-only sentence");
});
