#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null

// Git's pre-push hook of this repository (linked in ../default.nix): a push to
// main runs check.ts on the pushed commit and stops when it fails.
// `git push --no-verify` skips it.

import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { run } from "../lib/proc.ts";

const CHECK = "home/programs/agents/scripts/check.ts";

/** The commit a push would leave on main, from the lines Git writes to the hook. */
export function pushedToMain(stdin: string): string | undefined {
  for (const line of stdin.split("\n")) {
    const [, sha, remoteRef] = line.split(" ");
    if (remoteRef === "refs/heads/main" && !/^0+$/.test(sha)) return sha;
  }
}

async function git(...args: string[]): Promise<string> {
  const r = await run("git", args);
  if (r.code !== 0) throw new Error(`git ${args[0]}: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

async function main(): Promise<number> {
  const sha = pushedToMain(await text(process.stdin));
  if (sha === undefined) return 0;

  const root = await git("rev-parse", "--show-toplevel");
  // Git hands a hook GIT_DIR and the like, which would point the tests' own
  // repositories back at this one.
  for (const name of (await git("rev-parse", "--local-env-vars")).split("\n")) {
    delete process.env[name];
  }

  // A checkout of the commit, because the working tree can hold what another
  // session is still writing.
  const temp = realpathSync(await mkdtemp(join(tmpdir(), "pre-push-")));
  const dir = join(temp, "dotfiles");
  try {
    await git("-C", root, "worktree", "add", "--quiet", "--detach", dir, sha);
    if (!existsSync(join(dir, CHECK))) return 0;
    await symlink(join(root, "node_modules"), join(dir, "node_modules"));
    const check = await run(join(dir, CHECK));
    if (check.code === 0) return 0;
    console.error(
      `${check.stdout}${check.stderr}\npre-push: check.ts failed on ${
        sha.slice(0, 7)
      }; nothing was pushed`,
    );
    return 1;
  } finally {
    await run("git", ["-C", root, "worktree", "remove", "--force", dir]);
    await rm(temp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  process.exit(
    await main().catch((e) => {
      console.error(`pre-push: ${(e as Error).message}`);
      return 1;
    }),
  );
}
