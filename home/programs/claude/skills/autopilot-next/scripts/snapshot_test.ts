import { test } from "bun:test";
import { assertEquals, assertMatch, assertStringIncludes } from "@std/assert";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../../../agents/lib/proc.ts";

const script = join(import.meta.dirname, "snapshot.ts");

test("snapshot writes the diff from Start with new files, leaves the index alone, and builds the breaker worktree", async () => {
  const repo = mkdtempSync(join(tmpdir(), "snapshot-"));
  const git = (...args: string[]) => run("git", args, { cwd: repo });
  await git("init", "-q");
  await git("config", "user.email", "t@example.com");
  await git("config", "user.name", "t");
  writeFileSync(join(repo, "a.txt"), "a\n");
  await git("add", "-A");
  await git("commit", "-qm", "init");
  const start = (await git("rev-parse", "HEAD")).stdout.trim();
  writeFileSync(join(repo, "a.txt"), "a2\n");
  writeFileSync(join(repo, "new.txt"), "n\n");
  const out = join(repo, "..", `${repo.split("/").pop()}-u1`);
  const r = await run(script, ["--start", start, "--out", out, "--breaker"], { cwd: repo });
  assertEquals(r.code, 0, r.stdout + r.stderr);
  assertMatch(r.stdout, /^Tree: [0-9a-f]{40}$/m);
  const diff = readFileSync(`${out}.gate.diff`, "utf8");
  assertStringIncludes(diff, "+a2");
  assertStringIncludes(diff, "new.txt");
  assertEquals((await git("status", "--porcelain")).stdout, " M a.txt\n?? new.txt\n");
  assertEquals(readFileSync(join(`${out}.breaker`, "new.txt"), "utf8"), "n\n");
  assertEquals(existsSync(`${out}.index`), false);
});
