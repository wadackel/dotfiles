#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null
// Writes a unit's review diff from Start, new files included, without touching the real index,
// and with --breaker builds the breaker's worktree from the same tree.
// Usage: snapshot.ts --start <sha> --out <scratch>/<slug> [--breaker] [--repo <dir>]
// Prints Tree:, Diff:, Files: and, with --breaker, Breaker:. Exit 1 when a git command failed.

import { copyFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { run } from "../../../../agents/lib/proc.ts";

const { values: a } = parseArgs({
  options: {
    start: { type: "string" },
    out: { type: "string" },
    breaker: { type: "boolean", default: false },
    repo: { type: "string", default: process.cwd() },
    help: { type: "boolean", default: false },
  },
});
if (a.help || !a.start || !a.out) {
  console.log("Usage: snapshot.ts --start <sha> --out <scratch>/<slug> [--breaker] [--repo <dir>]");
  process.exit(a.help ? 0 : 2);
}
const repo = a.repo!;
const git = async (args: string[], env?: Record<string, string>, stdin?: string) => {
  const r = await run("git", args, { cwd: repo, env, stdin });
  if (r.code !== 0) {
    console.log(`Error: git ${args.join(" ")}\n${r.stderr.trim()}`);
    process.exit(1);
  }
  return r.stdout;
};

const index = `${a.out}.index`;
copyFileSync((await git(["rev-parse", "--path-format=absolute", "--git-path", "index"])).trim(), index);
const env = { GIT_INDEX_FILE: index };
await git(["add", "-A"], env);
const tree = (await git(["write-tree"], env)).trim();
rmSync(index, { force: true });

const diff = await git(["diff", "-D", "--no-ext-diff", "--no-textconv", "--no-color", a.start, tree]);
writeFileSync(`${a.out}.gate.diff`, diff);
const stat = (await git(["diff", "--shortstat", a.start, tree])).trim() || "no change";
console.log(`Tree: ${tree}\nDiff: ${a.out}.gate.diff\nFiles: ${stat}`);

if (a.breaker) {
  const dir = `${a.out}.breaker`;
  await git(["worktree", "add", "--detach", dir, a.start]);
  const patch = await git(["diff", "--binary", a.start, tree]);
  if (patch) await run("git", ["-C", dir, "apply"], { stdin: patch }).then((r) => {
    if (r.code !== 0) {
      console.log(`Error: git apply in ${dir}\n${r.stderr.trim()}`);
      process.exit(1);
    }
  });
  if (existsSync(join(repo, "node_modules"))) await run("ln", ["-s", join(repo, "node_modules"), join(dir, "node_modules")]);
  console.log(`Breaker: ${dir}`);
}
