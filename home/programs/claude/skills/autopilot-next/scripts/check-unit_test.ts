import { test } from "bun:test";
import { assertEquals, assertMatch } from "@std/assert";
import { mkdtempSync, utimesSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../../../agents/lib/proc.ts";
import { absolutePaths, check, parseDoFile, repoPaths } from "./check-unit.ts";

test("parseDoFile reads Start, routes, real lines and Hits", () => {
  const d = parseDoFile(["- Start: 010a74cf8 (origin/main)", "## Hits", "- `src/a.ts:12` caller", "## Routes", "- route: not opened — the menu", "## Done states", "- real: emulator → /tmp/x/half.png"].join("\n"));
  assertEquals(d.start, "010a74cf8");
  assertEquals(d.hits.length, 1);
  assertEquals(d.routes.length, 1);
  assertEquals(d.real.length, 1);
});

test("paths are found in backticks and bare", () => {
  assertEquals(absolutePaths("real: run → /tmp/a/b.png, covers: x"), ["/tmp/a/b.png"]);
  assertEquals(repoPaths("- `docs/usage.md` and android/app/Foo.kt:12 read it"), ["docs/usage.md", "android/app/Foo.kt"]);
});

test("check reports a stale output, a route not opened and a hit the diff misses", async () => {
  const repo = mkdtempSync(join(tmpdir(), "check-unit-"));
  const git = (...args: string[]) => run("git", args, { cwd: repo });
  await git("init", "-q");
  await git("config", "user.email", "t@example.com");
  await git("config", "user.name", "t");
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src/a.ts"), "a\n");
  writeFileSync(join(repo, "src/b.ts"), "b\n");
  await git("add", "-A");
  await git("commit", "-qm", "init");
  const start = (await git("rev-parse", "HEAD")).stdout.trim();
  const shot = join(repo, "..", `${repo.split("/").pop()}-shot.png`);
  writeFileSync(shot, "png");
  utimesSync(shot, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  writeFileSync(join(repo, "src/a.ts"), "a2\n");
  const doFile = join(repo, "..", `${repo.split("/").pop()}.do.md`);
  writeFileSync(doFile, [`- Start: ${start}`, "## Hits", "- `src/b.ts` reads a", "## Routes", "- route: not opened — the screen", "## Done states", `- real: app → ${shot}`].join("\n"));
  const f = await check({ doFile, repo });
  assertEquals(f.length, 3);
  assertMatch(f[0], /^STALE:/);
  assertMatch(f[1], /^NOT OPENED:/);
  assertMatch(f[2], /^HIT NOT IN DIFF: src\/b.ts/);
});
