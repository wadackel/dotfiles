import { test } from "bun:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asksUser, units } from "./asks-user.ts";

async function withModelDir(fn: (dir: string) => Promise<void> | void) {
  const before = process.env.AGENTOWER_ASKS_DIR;
  const dir = await mkdtemp(join(tmpdir(), "asks-"));
  process.env.AGENTOWER_ASKS_DIR = dir;
  try {
    await fn(dir);
  } finally {
    if (before === undefined) delete process.env.AGENTOWER_ASKS_DIR;
    else process.env.AGENTOWER_ASKS_DIR = before;
    await rm(dir, { recursive: true });
  }
}

const install = async (dir: string, script: string) => {
  await writeFile(join(dir, "asks"), `#!/bin/sh\n${script}\n`);
  await chmod(join(dir, "asks"), 0o755);
  await writeFile(join(dir, "threshold"), "1.5\n");
};

test("asksUser: the model's score decides against its threshold", async () => {
  await withModelDir(async (dir) => {
    await install(dir, "grep -q merge && echo 2.1 || echo 0.4");
    assert.equal(asksUser("PR 7 is waiting for the merge."), true);
    assert.equal(asksUser("Is this one asked?"), false);
  });
});

test("asksUser: without a model, or when it fails, a closing question asks", async () => {
  await withModelDir(async (dir) => {
    assert.equal(asksUser("Fixed.\n\nCommit this?"), true);
    assert.equal(asksUser("直しました。\n\nマージしますか？"), true);
    assert.equal(asksUser("Why did it fail?\n\nThe cache was stale."), false);
    assert.equal(asksUser("See https://example.com/a?b=c."), false);
    assert.equal(asksUser(""), false);
    await install(dir, "exit 1");
    assert.equal(asksUser("Shall I push it?"), true);
  });
});

test("units: sentences, table rows and code blocks", () => {
  assert.deepEqual(
    units(
      "## 結果\n直しました。次は https://example.com/a を見て。\n\n| a | b |\n|---|---|\n| 1 | 2 |\n```sh\nmake\n  deploy\n```\nIt works. Try it",
    ),
    [
      "## 結果",
      "直しました。",
      "次は URL を見て。",
      "| a | b |",
      "| 1 | 2 |",
      "```make deploy",
      "It works.",
      "Try it",
    ],
  );
});
