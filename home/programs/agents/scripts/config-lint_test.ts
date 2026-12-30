import { test } from "bun:test";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run as runCommand } from "../lib/proc.ts";

const SCRIPT = join(import.meta.dirname, "config-lint.ts");

type Outcome = { code: number; stdout: string; stderr: string };

async function withRepo(
  files: Record<string, string>,
  fn: (root: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "config-lint-test-"));
  try {
    const all = {
      "flake.nix": "{ }\n",
      ...files,
    };
    for (const [rel, body] of Object.entries(all)) {
      const path = `${root}/${rel}`;
      await mkdir(path.slice(0, path.lastIndexOf("/")), {
        recursive: true,
      });
      await writeFile(path, body);
    }
    await fn(root);
  } finally {
    await rm(root, { recursive: true });
  }
}

async function run(root: string): Promise<Outcome> {
  const out = await runCommand(SCRIPT, [root]);
  return { code: out.code, stdout: out.stdout, stderr: out.stderr };
}

test("a vendored skill directory with a source marker is skipped", async () => {
  await withRepo({
    "home/programs/agents/skills/v/.figma-source": "upstream: x\n",
    "home/programs/agents/skills/v/config.json": '{"p": "/Users/alice"}',
  }, async (root) => {
    const r = await run(root);
    assertEquals(r.code, 0, r.stdout + r.stderr);
  });
});

test("home literals are errors; templates, wildcards, allow lines, and fixtures pass", async () => {
  await withRepo({
    "home/programs/claude/settings.json": [
      '{"a": "Read(//Users/alice/Documents/**)",',
      ' "b": "Bash(dscl . -read /Users/alice GeneratedUID)",',
      ' "c": "Bash(rm -rf /Users/*)",',
      ' "d": "/Users/$USER/x",',
      ' "e": "/Users/${username}/x"}',
    ].join("\n"),
    "darwin/x.nix": "# /Users/alice/x  config-lint: allow\n",
    "home/programs/x/fixtures/f.json": '{"p": "/Users/alice"}',
  }, async (root) => {
    const r = await run(root);
    assertEquals(r.code, 1, r.stdout + r.stderr);
    assertStringIncludes(
      r.stdout,
      "home/programs/claude/settings.json:1:[error] home-literal:",
    );
    assertStringIncludes(
      r.stdout,
      "home/programs/claude/settings.json:2:[error] home-literal:",
    );
    assertStringIncludes(r.stdout, "2 errors");
  });
});

test("symlinks are not followed", async () => {
  await withRepo({
    "outside/fixtures/y/config.json": '{"p": "/Users/alice"}',
  }, async (root) => {
    await mkdir(`${root}/home/programs/claude/skills`, {
      recursive: true,
    });
    await symlink(
      `${root}/outside/fixtures/y`,
      `${root}/home/programs/claude/skills/y`,
    );
    const r = await run(root);
    assertEquals(r.code, 0, r.stdout + r.stderr);
  });
});

test("a checkout is linted without what .gitignore leaves out, new files included", async () => {
  await withRepo({
    ".gitignore": ".runs/\n",
    ".runs/recorded.json": '{"p": "/Users/alice"}',
    "new.json": '{"p": "/Users/alice"}',
  }, async (root) => {
    assertEquals((await runCommand("git", ["init", "-q", root])).code, 0);
    const r = await run(root);
    assertEquals(r.code, 1, r.stdout + r.stderr);
    assertStringIncludes(r.stdout, "new.json:1:[error] home-literal:");
    assertStringIncludes(r.stdout, "1 errors");
  });
});

test("a tracked directory that became a file does not stop the lint", async () => {
  await withRepo({
    "d/x.json": "{}",
    "new.json": '{"p": "/Users/alice"}',
  }, async (root) => {
    const git = (...args: string[]) => runCommand("git", ["-C", root, ...args]);
    assertEquals((await git("init", "-q")).code, 0);
    assertEquals((await git("add", "d/x.json")).code, 0);
    await rm(join(root, "d"), { recursive: true });
    await writeFile(join(root, "d"), "");
    const r = await run(root);
    assertStringIncludes(r.stdout, "new.json:1:[error] home-literal:");
    assertStringIncludes(r.stdout, "1 errors");
  });
});

test("a root without flake.nix is a usage error, not an empty lint", async () => {
  const root = await mkdtemp(join(tmpdir(), "config-lint-test-"));
  try {
    const r = await run(root);
    assertEquals(r.code, 2, r.stdout + r.stderr);
    assertStringIncludes(r.stderr, "flake.nix");
  } finally {
    await rm(root, { recursive: true });
  }
});

test("the script imports only node: modules so it runs without node_modules", async () => {
  const src = await readFile(SCRIPT, "utf8");
  const specifiers = [
    ...src.matchAll(/^import\s[^;]*?from\s+"([^"]+)";$/gm),
    ...src.matchAll(/^import\s+"([^"]+)";$/gm),
    ...src.matchAll(/\bimport\(\s*"([^"]+)"/g),
  ].map((m) => m[1]);
  assert(specifiers.length > 0, "the import scan found nothing");
  for (const specifier of specifiers) {
    assert(
      specifier.startsWith("node:"),
      `config-lint.ts must import only node: modules, found ${specifier}`,
    );
  }
  assertEquals(src.match(/^import\b/gm)?.length, specifiers.length);
});
