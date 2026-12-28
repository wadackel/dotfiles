// write-policy: allow — this file holds the real identifier as test data.
import { test } from "bun:test";
import { assertEquals, assertStringIncludes } from "@std/assert";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../agents/lib/proc.ts";
import {
  findIdentifiers,
  hasInlinePythonFileWrite,
  hintKey,
  isFixturePath,
  newContent,
  SKILL_HINT,
  takeSkillHint,
} from "./write-policy.ts";

const HOOK_SCRIPT = join(import.meta.dirname, "write-policy.ts");

async function invokeHook(
  hookInput: Record<string, unknown>,
  env: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const { code, stdout, stderr } = await run(HOOK_SCRIPT, [], {
    stdin: JSON.stringify(hookInput),
    env,
  });
  return { code, stdout, stderr };
}

test("isFixturePath matches test directories and test file names", () => {
  assertEquals(isFixturePath("/r/tests/fixtures/a.json"), true);
  assertEquals(isFixturePath("/r/src/foo_test.ts"), true);
  assertEquals(isFixturePath("/r/src/foo.spec.ts"), true);
  assertEquals(isFixturePath("/r/src/foo.spec.md.ts"), true);
  assertEquals(isFixturePath("/r/plans/foo.spec.md"), false);
  assertEquals(isFixturePath("/r/fixtures/foo.spec.md"), true);
  assertEquals(isFixturePath("/r/src/foo.ts"), false);
});

test("findIdentifiers and newContent cover the three tools", () => {
  assertEquals(findIdentifiers("x wadackels-MacBook y"), [
    "wadackels-MacBook",
    "wadackel",
  ]);
  assertEquals(
    newContent({ tool_name: "Write", tool_input: { content: "a" } }),
    "a",
  );
  assertEquals(
    newContent({ tool_name: "Edit", tool_input: { new_string: "b" } }),
    "b",
  );
  assertEquals(
    newContent({
      tool_name: "MultiEdit",
      tool_input: { edits: [{ new_string: "c" }, { new_string: "d" }] },
    }),
    "c\nd",
  );
});

test("findIdentifiers ignores the identifier on package and import lines only", () => {
  assertEquals(
    findIdentifiers(
      'package dev.wadackel.app\n\n  import dev.wadackel.app.Foo\nimport { x } from "@wadackel/pkg";\n',
    ),
    [],
  );
  assertEquals(
    findIdentifiers('package dev.wadackel.app\nval home = "/Users/wadackel"\n'),
    ["wadackel"],
  );
  assertEquals(findIdentifiers('val s = "import /Users/wadackel"'), [
    "wadackel",
  ]);
});

test("entry point: a new test file whose only identifier is its package passes (exit 0)", async () => {
  const { code, stderr } = await invokeHook({
    tool_name: "Write",
    tool_input: {
      file_path: "/tmp/nonexistent-repo/app/src/test/kotlin/dev/x/NewTest.kt",
      content:
        "package dev.wadackel.app\n\nimport dev.wadackel.app.Foo\n\nclass NewTest\n",
    },
  });
  assertEquals(code, 0, stderr);
});

test("entry point: a fixture write with the user name is blocked (exit 2)", async () => {
  const { code, stderr } = await invokeHook({
    tool_name: "Write",
    tool_input: {
      file_path: "/tmp/nonexistent-repo/tests/fixtures/a.json",
      content: '{"home": "/Users/wadackel"}',
    },
  });
  assertEquals(code, 2, stderr);
  assertStringIncludes(stderr, '[write-policy] Personal identifier "wadackel"');
  assertStringIncludes(stderr, "write-policy: allow");
  assertStringIncludes(
    stderr,
    "Blocked: /tmp/nonexistent-repo/tests/fixtures/a.json",
  );
});

test("entry point: the same content outside a fixture path passes (exit 0)", async () => {
  const { code } = await invokeHook({
    tool_name: "Write",
    tool_input: {
      file_path: "/tmp/nonexistent-repo/src/config.ts",
      content: "const home = '/Users/wadackel';",
    },
  });
  assertEquals(code, 0);
});

test("entry point: a placeholder path in a fixture passes (exit 0)", async () => {
  const { code } = await invokeHook({
    tool_name: "Write",
    tool_input: {
      file_path: "/tmp/nonexistent-repo/fixtures/a.json",
      content: '{"home": "/Users/me"}',
    },
  });
  assertEquals(code, 0);
});

test("entry point: MultiEdit is blocked when a later edit carries the identifier", async () => {
  const { code, stderr } = await invokeHook({
    tool_name: "MultiEdit",
    tool_input: {
      file_path: "/tmp/nonexistent-repo/src/a_test.ts",
      edits: [{ old_string: "x", new_string: "y" }, {
        old_string: "z",
        new_string: "tsuyoshi.wada",
      }],
    },
  });
  assertEquals(code, 2, stderr);
  assertStringIncludes(stderr, '"tsuyoshi.wada"');
});

test("entry point: an existing fixture that already carries the identifier stays editable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "write-policy-"));
  try {
    const path = `${dir}/fixtures/existing_test.ts`;
    await mkdir(`${dir}/fixtures`);
    await writeFile(path, 'const p = "/Users/wadackel/dotfiles";\n');
    const same = await invokeHook({
      tool_name: "Edit",
      tool_input: {
        file_path: path,
        old_string: "dotfiles",
        new_string: "wadackel/other",
      },
    });
    assertEquals(same.code, 0, same.stderr);
    const longer = await invokeHook({
      tool_name: "Edit",
      tool_input: {
        file_path: path,
        old_string: "dotfiles",
        new_string: "wadackels-MacBook",
      },
    });
    assertEquals(longer.code, 2, longer.stderr);
    assertStringIncludes(longer.stderr, '"wadackels-MacBook"');
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("entry point: the allow marker in the new content passes (exit 0)", async () => {
  const { code } = await invokeHook({
    tool_name: "Write",
    tool_input: {
      file_path: "/tmp/nonexistent-repo/tests/a.json",
      content: "// write-policy: allow\nwadackel",
    },
  });
  assertEquals(code, 0);
});

test("hasInlinePythonFileWrite blocks inline python file edits and allows read-only or non-python heredocs", () => {
  assertEquals(
    hasInlinePythonFileWrite(
      "cd ~/repo && python3 - <<'EOF'\np='src/a.ts'\ns=open(p).read()\nopen(p, 'w').write(s)\nEOF",
    ),
    true,
  );
  assertEquals(
    hasInlinePythonFileWrite(
      "python3 -c \"from pathlib import Path; Path('a.txt').write_text('x')\"",
    ),
    true,
  );
  assertEquals(
    hasInlinePythonFileWrite(
      "python3 - <<'PY'\nimport json\nprint(json.load(open('a.json')))\nPY",
    ),
    false,
  );
  assertEquals(
    hasInlinePythonFileWrite("python3 scripts/generate.py --out a.json"),
    false,
  );
  assertEquals(
    hasInlinePythonFileWrite(
      "git commit -F - <<'EOF'\nBlock python3 file writes\n\npython3 -c \"open('a', 'w').write('x')\"\nEOF",
    ),
    false,
  );
});

test("entry point: inline python file writes in Bash are blocked unless allow-marked", async () => {
  const blocked = await invokeHook({
    tool_name: "Bash",
    tool_input: {
      command:
        "cd ~/repo && python3 - <<'EOF'\nopen('a.ts', 'w').write('hi')\nEOF",
    },
  });
  assertEquals(blocked.code, 2, blocked.stderr);
  assertEquals(blocked.stdout, "");
  assertStringIncludes(blocked.stderr, "Inline python file write in Bash");
  assertStringIncludes(blocked.stderr, "Use Edit or Write instead");

  const escaped = await invokeHook({
    tool_name: "Bash",
    tool_input: {
      command:
        "# write-policy: allow\npython3 -c \"open('/tmp/a.bin', 'wb').write(b'x')\"",
    },
  });
  assertEquals(escaped.code, 0, escaped.stderr);
  assertEquals(escaped.stdout, "");
});

test("entry point: other tools and malformed input are ignored (exit 0)", async () => {
  const other = await invokeHook({
    tool_name: "Bash",
    tool_input: { command: "echo wadackel > tests/x" },
  });
  assertEquals(other.code, 0);
  const malformed = await run(HOOK_SCRIPT, [], { stdin: "not json" });
  assertEquals(malformed.code, 0);
});

test("takeSkillHint returns the hint once per session, only for a SKILL.md", async () => {
  const dir = await mkdtemp(join(tmpdir(), "skill-hint-"));
  try {
    assertEquals(takeSkillHint("/r/src/a.ts", "s1", dir), null);
    assertEquals(takeSkillHint("/r/skills/x/SKILL.md.bak", "s1", dir), null);
    assertEquals(takeSkillHint("/r/skills/x/MYSKILL.md", "s1", dir), null);
    assertEquals(takeSkillHint("/r/skills/x/SKILL.md", "s1", dir), SKILL_HINT);
    assertEquals(takeSkillHint("/r/skills/y/SKILL.md", "s1", dir), null);
    assertEquals(takeSkillHint("/r/skills/y/SKILL.md", "s2", dir), SKILL_HINT);
    assertEquals(takeSkillHint("SKILL.md", undefined, dir), SKILL_HINT);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("entry point: the first SKILL.md edit of a session gets the hint as context", async () => {
  const session_id = `write-policy-test-${crypto.randomUUID()}`;
  const marker = join(tmpdir(), "claude-skill-hint", `${session_id}-main`);
  const input = {
    session_id,
    tool_name: "Edit",
    tool_input: {
      file_path: "/tmp/nonexistent-repo/skills/x/SKILL.md",
      old_string: "a",
      new_string: "b",
    },
  };
  try {
    const first = await invokeHook(input);
    assertEquals(first.code, 0, first.stderr);
    const out = JSON.parse(first.stdout);
    assertEquals(out.hookSpecificOutput.hookEventName, "PreToolUse");
    assertEquals(out.hookSpecificOutput.additionalContext, SKILL_HINT);
    const second = await invokeHook(input);
    assertEquals(second.code, 0, second.stderr);
    assertEquals(second.stdout, "");
  } finally {
    await rm(marker, { force: true });
  }
});

test("entry point: a blocked SKILL.md fixture write gets no hint and keeps it for later", async () => {
  const session_id = `write-policy-test-${crypto.randomUUID()}`;
  const marker = join(tmpdir(), "claude-skill-hint", `${session_id}-main`);
  try {
    const blocked = await invokeHook({
      session_id,
      tool_name: "Write",
      tool_input: {
        file_path: "/tmp/nonexistent-repo/tests/fixtures/SKILL.md",
        content: "home: /Users/wadackel",
      },
    });
    assertEquals(blocked.code, 2, blocked.stderr);
    assertEquals(blocked.stdout, "");
    const later = await invokeHook({
      session_id,
      tool_name: "Write",
      tool_input: {
        file_path: "/tmp/nonexistent-repo/skills/x/SKILL.md",
        content: "body",
      },
    });
    assertEquals(later.code, 0, later.stderr);
    assertStringIncludes(later.stdout, "additionalContext");
  } finally {
    await rm(marker, { force: true });
  }
});

test("hintKey separates the main session from each subagent", () => {
  assertEquals(hintKey({ session_id: "s1" }), "s1-main");
  assertEquals(hintKey({ session_id: "s1", agent_id: "a9" }), "s1-a9");
  assertEquals(hintKey({}), undefined);
});

test("entry point: a subagent gets its own hint after the main session took one", async () => {
  const session_id = `write-policy-test-${crypto.randomUUID()}`;
  const markers = [`${session_id}-main`, `${session_id}-a1`].map((k) =>
    join(tmpdir(), "claude-skill-hint", k)
  );
  const edit = (agent: Record<string, string>) =>
    invokeHook({
      session_id,
      ...agent,
      tool_name: "Write",
      tool_input: {
        file_path: "/tmp/nonexistent-repo/skills/x/SKILL.md",
        content: "body",
      },
    });
  try {
    assertStringIncludes((await edit({})).stdout, "additionalContext");
    const sub = await edit({ agent_id: "a1", agent_type: "general-purpose" });
    assertEquals(sub.code, 0, sub.stderr);
    assertStringIncludes(sub.stdout, "additionalContext");
    assertEquals((await edit({ agent_id: "a1" })).stdout, "");
  } finally {
    for (const m of markers) await rm(m, { force: true });
  }
});

test("entry point: a SKILL.md fixture write that passes still gets the hint", async () => {
  const session_id = `write-policy-test-${crypto.randomUUID()}`;
  const marker = join(tmpdir(), "claude-skill-hint", `${session_id}-main`);
  try {
    const { code, stdout, stderr } = await invokeHook({
      session_id,
      tool_name: "Write",
      tool_input: {
        file_path: "/tmp/nonexistent-repo/tests/fixtures/SKILL.md",
        content: "home: /Users/me",
      },
    });
    assertEquals(code, 0, stderr);
    assertStringIncludes(stdout, "additionalContext");
  } finally {
    await rm(marker, { force: true });
  }
});

test("entry point: CLAUDE_SKILL_HINT_SKIP=1 suppresses the hint and keeps it for later", async () => {
  const session_id = `write-policy-test-${crypto.randomUUID()}`;
  const marker = join(tmpdir(), "claude-skill-hint", `${session_id}-main`);
  const input = {
    session_id,
    tool_name: "Write",
    tool_input: {
      file_path: "/tmp/nonexistent-repo/skills/x/SKILL.md",
      content: "body",
    },
  };
  try {
    const skipped = await invokeHook(input, { CLAUDE_SKILL_HINT_SKIP: "1" });
    assertEquals(skipped.code, 0, skipped.stderr);
    assertEquals(skipped.stdout, "");
    assertStringIncludes((await invokeHook(input)).stdout, "additionalContext");
  } finally {
    await rm(marker, { force: true });
  }
});

test("hasInlinePythonFileWrite lets a write through only when every target is in a temp folder", () => {
  const py = (code: string) => `python3 - <<'EOF'\n${code}\nEOF`;
  const write = "p='a.py'\ns=open(p).read()\nopen(p,'w').write(s)";
  const repo = "/Users/me/repo";
  assertEquals(hasInlinePythonFileWrite(py(write), "/private/tmp/x"), false);
  assertEquals(
    hasInlinePythonFileWrite("T=/tmp/x; cd $T/w && " + py(write), repo),
    false,
  );
  assertEquals(
    hasInlinePythonFileWrite(
      py("p='/tmp/x/a.py'\nopen(p,'w').write('x')"),
      repo,
    ),
    false,
  );
  assertEquals(hasInlinePythonFileWrite(py(write), repo), true);
  assertEquals(
    hasInlinePythonFileWrite("cd ~/repo && " + py(write), "/tmp/x"),
    true,
  );
  assertEquals(
    hasInlinePythonFileWrite(
      py("p='/Users/me/repo/a.py'\nopen(p,'w').write('x')"),
      "/tmp/x",
    ),
    true,
  );
  assertEquals(
    hasInlinePythonFileWrite(
      py(
        "open('/tmp/x/a','w').write('x')\np='src/a.py'\nopen(p,'w').write('x')",
      ),
      repo,
    ),
    true,
  );
  assertEquals(
    hasInlinePythonFileWrite(
      py("open('/tmp/../Users/me/a','w').write('x')"),
      repo,
    ),
    true,
  );
  // Path('/tmp/...').write_text(...) and variable-assigned Path('/tmp/...') stay allowed in scratch.
  assertEquals(
    hasInlinePythonFileWrite(
      py(
        "from pathlib import Path\nPath('/tmp/batch-u1/a.txt').write_text('hi')",
      ),
      repo,
    ),
    false,
  );
  assertEquals(
    hasInlinePythonFileWrite(
      py(
        "import pathlib\np = pathlib.Path('/tmp/batch-u1/b.bin')\np.write_bytes(b'x')",
      ),
      repo,
    ),
    false,
  );
  assertEquals(
    hasInlinePythonFileWrite(
      py("from pathlib import Path\nPath('src/a.txt').write_text('hi')"),
      repo,
    ),
    true,
  );
  assertEquals(
    hasInlinePythonFileWrite(
      py("from pathlib import Path\np = Path('src/a.txt')\np.write_text('hi')"),
      repo,
    ),
    true,
  );
});
