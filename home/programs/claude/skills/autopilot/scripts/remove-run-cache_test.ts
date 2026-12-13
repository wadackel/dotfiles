import { assert, assertEquals, assertMatch } from "@std/assert";
import { test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../../../agents/lib/proc.ts";
import { human, runCacheOf } from "./remove-run-cache.ts";

const SCRIPT = join(import.meta.dirname, "remove-run-cache.ts");
const BUN_FLAGS = ["--no-env-file", "--no-install", "--config=/dev/null"];
const RUN = "20261128T0156-iteration-speed";
const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

async function git(cwd: string, ...args: string[]) {
  const r = await run("git", ["-C", cwd, ...args], { env: GIT_ENV });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

type Fixture = {
  base: string;
  home: string;
  main: string;
  /** ~/.cache/autopilot/<run> of the fixture's home. */
  cache: string;
  ledger: (status: string) => Promise<string>;
  cli: (ledger: string, cwd?: string) => ReturnType<typeof run>;
};

async function withFixture(fn: (f: Fixture) => Promise<void>): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "run-cache-")));
  const home = join(base, "home");
  const main = join(base, "repo");
  const cache = join(home, ".cache", "autopilot", RUN);
  try {
    await mkdir(cache, { recursive: true });
    await git(base, "init", "-q", "-b", "main", main);
    await writeFile(join(main, ".gitignore"), "target\nbuild/\n");
    await writeFile(join(main, "a.txt"), "a\n");
    await git(main, "add", ".");
    await git(main, "commit", "-q", "-m", "init");
    const ledger = async (status: string) => {
      const path = join(base, `${RUN}.autopilot.md`);
      await writeFile(
        path,
        `# Autopilot: speed\n\nStatus: ${status}\nGoal: g\n\n## Units\n`,
      );
      return path;
    };
    const cli = (ledger: string, cwd = main) =>
      run(process.execPath, [...BUN_FLAGS, SCRIPT, "--ledger", ledger], {
        cwd,
        env: { ...GIT_ENV, HOME: home },
      });
    await fn({ base, home, main, cache, ledger, cli });
  } finally {
    await chmod(base, 0o755).catch(() => {});
    await run("chmod", ["-R", "u+rwx", base]);
    await rm(base, { recursive: true, force: true });
  }
}

const fill = async (dir: string, file = "f", bytes = 8192) => {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, file), "x".repeat(bytes));
};

test("the run's folder is derived from the ledger's name, and other names are refused", () => {
  assertEquals(
    runCacheOf(`/p/${RUN}.autopilot.md`, "/h"),
    `/h/.cache/autopilot/${RUN}`,
  );
  for (const bad of ["x.md", "..autopilot.md", "2026-x.autopilot.md", "/p/"]) {
    let thrown = false;
    try {
      runCacheOf(bad, "/h");
    } catch {
      thrown = true;
    }
    assert(thrown, bad);
  }
});

test("sizes read like du -h", () => {
  assertEquals(human(0), "0B");
  assertEquals(human(8192), "8K");
  assertEquals(human(3 * 1024 ** 2), "3M");
  assertEquals(human(61.24 * 1024 ** 3), "61.2G");
});

test("a closed run's folders are removed, read-only ones included, and so is the run's folder", async () => {
  await withFixture(async ({ cli, cache, ledger }) => {
    await fill(join(cache, "lane-1", "target", "debug"));
    await fill(
      join(cache, "lane-2", "work", "u39", "shoptemp", "keep"),
      "file",
    );
    await chmod(
      join(cache, "lane-2", "work", "u39", "shoptemp", "keep"),
      0o555,
    );
    const r = await cli(await ledger("finished"));
    assertEquals(r.stderr, "");
    assertEquals(r.code, 0);
    const lines = r.stdout.trim().split("\n");
    assertMatch(
      lines[0] ?? "",
      new RegExp(`^removed ${cache}/lane-1 \\(\\d+K\\)$`),
    );
    assertMatch(
      lines[1] ?? "",
      new RegExp(`^removed ${cache}/lane-2 \\(\\d+K\\)$`),
    );
    assertMatch(lines[2] ?? "", /^freed \d+K$/);
    assert(!existsSync(cache));
  });
});

test("a parked run is closed too", async () => {
  await withFixture(async ({ cli, cache, ledger }) => {
    await fill(join(cache, "lane-1"));
    const r = await cli(await ledger("parked"));
    assertEquals(r.code, 0);
    assert(!existsSync(cache));
  });
});

test("a running run is refused and nothing is removed", async () => {
  await withFixture(async ({ cli, cache, ledger }) => {
    await fill(join(cache, "lane-1"));
    const r = await cli(await ledger("running"));
    assertEquals(r.code, 2);
    assertEquals(
      r.stderr,
      "refused: the ledger's Status is running: the run is not closed\n",
    );
    assert(existsSync(join(cache, "lane-1", "f")));
  });
});

test("a ledger without a Status line is refused", async () => {
  await withFixture(async ({ cli, cache, base }) => {
    await fill(join(cache, "lane-1"));
    const path = join(base, `${RUN}.autopilot.md`);
    await writeFile(path, "# Autopilot: speed\n");
    const r = await cli(path);
    assertEquals(r.code, 2);
    assertMatch(r.stderr, /Status is missing/);
    assert(existsSync(join(cache, "lane-1", "f")));
  });
});

test("a folder a worktree links into is kept, at the top or below it", async () => {
  await withFixture(async ({ cli, cache, ledger, main, base }) => {
    await fill(join(cache, "lane-1", "target"));
    await fill(join(cache, "lane-2", "target"));
    await fill(join(cache, "lane-3", "target"));
    const wt1 = join(base, "wt1");
    const wt2 = join(base, "wt2");
    await git(main, "worktree", "add", "-q", "-b", "u1", wt1);
    await git(main, "worktree", "add", "-q", "-b", "u2", wt2);
    await symlink(join(cache, "lane-1", "target"), join(wt1, "target"));
    await mkdir(join(wt2, "native"));
    await symlink(
      join(cache, "lane-2", "target"),
      join(wt2, "native", "target"),
    );
    const r = await cli(await ledger("finished"));
    assertEquals(r.code, 0);
    const lines = r.stdout.trim().split("\n");
    assertEquals(lines[0], `kept ${cache}/lane-1: linked from ${wt1}/target`);
    assertEquals(
      lines[1],
      `kept ${cache}/lane-2: linked from ${wt2}/native/target`,
    );
    assertMatch(lines[2] ?? "", new RegExp(`^removed ${cache}/lane-3 `));
    assert(existsSync(join(cache, "lane-1", "target", "f")));
    assert(existsSync(join(cache, "lane-2", "target", "f")));
    assert(!existsSync(join(cache, "lane-3")));
  });
});

test("a link in node_modules or deeper than the build output does not keep a folder", async () => {
  await withFixture(async ({ cli, cache, ledger, main }) => {
    await fill(join(cache, "lane-1"));
    await fill(join(cache, "lane-2"));
    await mkdir(join(main, "node_modules", "x"), { recursive: true });
    await symlink(join(cache, "lane-1"), join(main, "node_modules", "x", "l"));
    await mkdir(join(main, "a", "b", "c"), { recursive: true });
    await symlink(join(cache, "lane-2"), join(main, "a", "b", "c", "l"));
    const r = await cli(await ledger("finished"));
    assertEquals(r.code, 0);
    assert(!existsSync(cache));
  });
});

test("a symlink inside the cache is removed without touching what it points at", async () => {
  await withFixture(async ({ cli, cache, ledger, base }) => {
    const outside = join(base, "outside");
    await fill(outside, "keep-me");
    await chmod(outside, 0o555);
    await mkdir(join(cache, "lane-1"), { recursive: true });
    await symlink(outside, join(cache, "lane-1", "repo"));
    await symlink(outside, join(cache, "lane-2"));
    const r = await cli(await ledger("finished"));
    assertEquals(r.code, 0);
    assert(!existsSync(cache));
    assert(existsSync(join(outside, "keep-me")));
    assertEquals(statSync(outside).mode & 0o777, 0o555);
  });
});

test("a clean worktree made inside the cache is removed with its folder", async () => {
  await withFixture(async ({ cli, cache, ledger, main }) => {
    const wt = join(cache, "lane-1", "u32", "base");
    await mkdir(join(cache, "lane-1", "u32"), { recursive: true });
    await git(main, "worktree", "add", "-q", "--detach", wt);
    await fill(join(wt, "build"));
    const r = await cli(await ledger("finished"));
    assertEquals(r.code, 0);
    assertMatch(r.stdout, new RegExp(`^removed ${cache}/lane-1 `));
    assert(!existsSync(cache));
    assert(!(await git(main, "worktree", "list")).includes(wt));
  });
});

test("a clean worktree linking into its own folder does not keep it", async () => {
  await withFixture(async ({ cli, cache, ledger, main }) => {
    const wt = join(cache, "lane-1", "u32", "base");
    await mkdir(join(cache, "lane-1", "u32"), { recursive: true });
    await git(main, "worktree", "add", "-q", "--detach", wt);
    await fill(join(cache, "lane-1", "target"));
    await symlink(join(cache, "lane-1", "target"), join(wt, "target"));
    const r = await cli(await ledger("finished"));
    assertMatch(r.stdout, new RegExp(`^removed ${cache}/lane-1 `));
    assert(!existsSync(cache));
  });
});

test("a worktree inside the cache that holds work keeps its folder", async () => {
  await withFixture(async ({ cli, cache, ledger, main }) => {
    const wt = join(cache, "lane-1", "u32", "base");
    await mkdir(join(cache, "lane-1", "u32"), { recursive: true });
    await git(main, "worktree", "add", "-q", "--detach", wt);
    await writeFile(join(wt, "new.txt"), "n\n");
    await fill(join(cache, "lane-2"));
    const r = await cli(await ledger("finished"));
    assertEquals(r.code, 0);
    const lines = r.stdout.trim().split("\n");
    assertEquals(
      lines[0],
      `kept ${cache}/lane-1: holds the worktree ${wt} (1 uncommitted (?? new.txt))`,
    );
    assertMatch(lines[1] ?? "", new RegExp(`^removed ${cache}/lane-2 `));
    assert(existsSync(join(wt, "new.txt")));
  });
});

test("another run's cache is left alone", async () => {
  await withFixture(async ({ cli, cache, ledger, home }) => {
    const other = join(home, ".cache", "autopilot", "20261201T0000-other");
    await fill(join(other, "lane-1"));
    await fill(join(cache, "lane-1"));
    const r = await cli(await ledger("finished"));
    assertEquals(r.code, 0);
    assert(!existsSync(cache));
    assert(existsSync(join(other, "lane-1", "f")));
  });
});

test("a worktree kept inside the cache also keeps the folder it links into", async () => {
  await withFixture(async ({ cli, cache, ledger, main }) => {
    const wt = join(cache, "lane-1", "base");
    await mkdir(join(cache, "lane-1"), { recursive: true });
    await git(main, "worktree", "add", "-q", "--detach", wt);
    await writeFile(join(wt, "new.txt"), "n\n");
    await fill(join(cache, "lane-2", "target"));
    await symlink(join(cache, "lane-2", "target"), join(wt, "target"));
    const r = await cli(await ledger("finished"));
    assertEquals(r.code, 0);
    assertEquals(
      r.stdout.trim().split("\n")[1],
      `kept ${cache}/lane-2: linked from ${wt}/target`,
    );
    assert(existsSync(join(cache, "lane-2", "target", "f")));
  });
});

test("a link through a symlinked ~/.cache still keeps its folder", async () => {
  await withFixture(async ({ cli, ledger, main, home, base }) => {
    const real = join(base, "cache-real");
    await mkdir(join(real, "autopilot", RUN), { recursive: true });
    await rm(join(home, ".cache"), { recursive: true });
    await symlink(real, join(home, ".cache"));
    const literal = join(home, ".cache", "autopilot", RUN);
    await fill(join(literal, "lane-1"));
    await fill(join(literal, "lane-2"));
    await symlink(join(literal, "lane-1", "target"), join(main, "target"));
    const r = await cli(await ledger("finished"));
    assertEquals(r.code, 0);
    const lines = r.stdout.trim().split("\n");
    const resolved = join(real, "autopilot", RUN);
    assertEquals(
      lines[0],
      `kept ${resolved}/lane-1: linked from ${main}/target`,
    );
    assertMatch(lines[1] ?? "", new RegExp(`^removed ${resolved}/lane-2 `));
  });
});

test("a run whose name extends this one's is another run", async () => {
  await withFixture(async ({ cli, cache, ledger, main }) => {
    const other = `${cache}0`;
    const wt = join(other, "lane-1", "base");
    await mkdir(join(other, "lane-1"), { recursive: true });
    await git(main, "worktree", "add", "-q", "--detach", wt);
    await fill(join(cache, "lane-10"));
    await mkdir(join(main, "x"));
    await symlink(join(cache, "lane-10"), join(main, "x", "lane"));
    await fill(join(cache, "lane-1"));
    const r = await cli(await ledger("finished"));
    assertEquals(r.code, 0);
    const lines = r.stdout.trim().split("\n");
    assertMatch(lines[0] ?? "", new RegExp(`^removed ${cache}/lane-1 `));
    assertEquals(lines[1], `kept ${cache}/lane-10: linked from ${main}/x/lane`);
    assert(existsSync(wt));
    assert((await git(main, "worktree", "list")).includes(wt));
  });
});

test("a run folder that is itself a link is refused and what it points at stays", async () => {
  await withFixture(async ({ cli, cache, ledger, base }) => {
    const elsewhere = join(base, "elsewhere");
    await fill(join(elsewhere, "docs"), "keep-me");
    await rm(cache, { recursive: true });
    await symlink(elsewhere, cache);
    const r = await cli(await ledger("finished"));
    assertEquals(r.code, 2);
    assertEquals(
      r.stderr,
      `refused: ${cache} is a link or a file, not the run's folder\n`,
    );
    assert(existsSync(join(elsewhere, "docs", "keep-me")));
  });
});

test("a run folder inside a worktree is refused", async () => {
  await withFixture(async ({ cli, ledger, main, home }) => {
    await rm(join(home, ".cache"), { recursive: true });
    await mkdir(join(main, "cache-home", "autopilot", RUN, "lane-1"), {
      recursive: true,
    });
    await writeFile(
      join(main, "cache-home", "autopilot", RUN, "lane-1", "f"),
      "x",
    );
    await symlink(join(main, "cache-home"), join(home, ".cache"));
    const r = await cli(await ledger("finished"));
    assertEquals(r.code, 2);
    assertMatch(r.stderr, /lies in the worktree /);
    assert(
      existsSync(join(main, "cache-home", "autopilot", RUN, "lane-1", "f")),
    );
  });
});

test("a git checkout in the cache keeps its folder while it holds work", async () => {
  await withFixture(async ({ cli, cache, ledger, main }) => {
    const clone = (lane: string) => join(cache, lane, "work", "repo");
    for (const lane of ["lane-1", "lane-2", "lane-3", "lane-4", "lane-5"]) {
      await mkdir(join(cache, lane, "work"), { recursive: true });
      await git(main, "clone", "-q", main, clone(lane));
    }
    await writeFile(join(clone("lane-2"), "a.txt"), "changed\n");
    await writeFile(join(clone("lane-3"), "b.txt"), "b\n");
    await git(clone("lane-3"), "add", ".");
    await git(clone("lane-3"), "commit", "-q", "-m", "local");
    await writeFile(join(clone("lane-4"), "out.log"), "o\n");
    await git(clone("lane-5"), "switch", "-q", "-c", "side");
    await writeFile(join(clone("lane-5"), "c.txt"), "c\n");
    await git(clone("lane-5"), "add", ".");
    await git(clone("lane-5"), "commit", "-q", "-m", "side");
    await git(clone("lane-5"), "switch", "-q", "main");
    const r = await cli(await ledger("parked"));
    assertEquals(r.code, 0);
    const lines = r.stdout.trim().split("\n");
    assertMatch(lines[0] ?? "", new RegExp(`^removed ${cache}/lane-1 `));
    assertEquals(
      lines[1],
      `kept ${cache}/lane-2: holds the git checkout ${
        clone("lane-2")
      } (1 uncommitted ( M a.txt))`,
    );
    assertEquals(
      lines[2],
      `kept ${cache}/lane-3: holds the git checkout ${
        clone("lane-3")
      } (commits no remote has)`,
    );
    assertEquals(
      lines[3],
      `kept ${cache}/lane-4: holds the git checkout ${
        clone("lane-4")
      } (1 uncommitted (?? out.log))`,
    );
    assertEquals(
      lines[4],
      `kept ${cache}/lane-5: holds the git checkout ${
        clone("lane-5")
      } (commits no remote has)`,
    );
    assert(existsSync(join(clone("lane-2"), "a.txt")));
  });
});

test("a link to the run folder itself keeps every folder", async () => {
  await withFixture(async ({ cli, cache, ledger, main }) => {
    await fill(join(cache, "lane-1"));
    await fill(join(cache, "lane-2"));
    await symlink(cache, join(main, "apcache"));
    const r = await cli(await ledger("finished"));
    assertEquals(r.code, 0);
    assertEquals(
      r.stdout,
      `kept ${cache}/lane-1: linked from ${main}/apcache\nkept ${cache}/lane-2: linked from ${main}/apcache\nfreed 0B\n`,
    );
  });
});

test("a link written through another name of the cache still keeps its folder", async () => {
  await withFixture(async ({ cli, cache, ledger, main, home, base }) => {
    await fill(join(cache, "lane-1", "target"));
    await symlink(join(home, ".cache"), join(base, "alias"));
    await symlink(
      join(base, "alias", "autopilot", RUN, "lane-1", "target"),
      join(main, "target"),
    );
    const r = await cli(await ledger("finished"));
    assertEquals(r.code, 0);
    assertEquals(
      r.stdout.split("\n")[0],
      `kept ${cache}/lane-1: linked from ${main}/target`,
    );
  });
});

test("a linked folder keeps the clean worktree inside it too", async () => {
  await withFixture(async ({ cli, cache, ledger, main }) => {
    const wt = join(cache, "lane-1", "u32", "base");
    await mkdir(join(cache, "lane-1", "u32"), { recursive: true });
    await git(main, "worktree", "add", "-q", "--detach", wt);
    await mkdir(join(main, "x"));
    await symlink(wt, join(main, "x", "base"));
    const r = await cli(await ledger("finished"));
    assertEquals(r.code, 0);
    assertEquals(
      r.stdout.split("\n")[0],
      `kept ${cache}/lane-1: linked from ${main}/x/base`,
    );
    assert(existsSync(join(wt, "a.txt")));
    assert((await git(main, "worktree", "list")).includes(wt));
  });
});

test("a link three levels below a worktree's top still keeps its folder", async () => {
  await withFixture(async ({ cli, cache, ledger, main }) => {
    await fill(join(cache, "lane-1", "target"));
    await mkdir(join(main, "crates", "app"), { recursive: true });
    await symlink(
      join(cache, "lane-1", "target"),
      join(main, "crates", "app", "target"),
    );
    const r = await cli(await ledger("finished"));
    assertEquals(
      r.stdout,
      `kept ${cache}/lane-1: linked from ${main}/crates/app/target\nfreed 0B\n`,
    );
  });
});

test("a hard-linked file counts once, and not at all while a link outside stays", async () => {
  await withFixture(async ({ cli, cache, ledger, base }) => {
    const deps = join(cache, "lane-1", "target", "debug", "deps");
    await fill(deps, "app-1234", 1024 * 1024);
    await link(
      join(deps, "app-1234"),
      join(cache, "lane-1", "target", "debug", "app"),
    );
    await fill(join(base, "outside"), "big", 2 * 1024 * 1024);
    await link(join(base, "outside", "big"), join(cache, "lane-1", "big"));
    const r = await cli(await ledger("finished"));
    assertEquals(r.code, 0);
    assertEquals(r.stdout, `removed ${cache}/lane-1 (1M)\nfreed 1M\n`);
    assert(existsSync(join(base, "outside", "big")));
  });
});

test("from another repository, a worktree with work in the cache still keeps its folder", async () => {
  await withFixture(async ({ cli, cache, ledger, main, base }) => {
    const other = join(base, "other");
    await git(base, "init", "-q", "-b", "main", other);
    const wt = join(cache, "lane-1", "u3");
    await mkdir(join(cache, "lane-1"), { recursive: true });
    await git(main, "worktree", "add", "-q", "--detach", wt);
    await writeFile(join(wt, "new.txt"), "unsaved\n");
    const r = await cli(await ledger("finished"), other);
    assertEquals(r.code, 0);
    assertEquals(
      r.stdout,
      `kept ${cache}/lane-1: holds the git checkout ${wt} (1 uncommitted (?? new.txt))\nfreed 0B\n`,
    );
  });
});

test("a run folder that is itself a checkout is refused from any repository", async () => {
  await withFixture(async ({ cli, cache, ledger, main, base }) => {
    const other = join(base, "other");
    await git(base, "init", "-q", "-b", "main", other);
    await rm(cache, { recursive: true });
    await git(main, "worktree", "add", "-q", "--detach", cache);
    await writeFile(join(cache, "new.txt"), "work\n");
    for (const cwd of [main, other]) {
      const r = await cli(await ledger("finished"), cwd);
      assertEquals(r.code, 2, cwd);
      assert(existsSync(join(cache, "new.txt")));
    }
  });
});

test("a clone holding only a stash keeps its folder", async () => {
  await withFixture(async ({ cli, cache, ledger, main }) => {
    const clone = join(cache, "lane-1", "repo");
    await mkdir(join(cache, "lane-1"), { recursive: true });
    await git(main, "clone", "-q", main, clone);
    await writeFile(join(clone, "a.txt"), "changed\n");
    await git(clone, "stash", "-q");
    const r = await cli(await ledger("finished"));
    assertEquals(
      r.stdout,
      `kept ${cache}/lane-1: holds the git checkout ${clone} (a stash)\nfreed 0B\n`,
    );
  });
});

test("two clones that are each other's remote are both kept", async () => {
  await withFixture(async ({ cli, cache, ledger, main }) => {
    const a = join(cache, "lane-1", "a");
    const b = join(cache, "lane-2", "b");
    for (const p of [a, b]) {
      await mkdir(join(p, ".."), { recursive: true });
      await git(main, "clone", "-q", main, p);
    }
    await git(a, "switch", "-q", "-c", "feat");
    await writeFile(join(a, "f.txt"), "f\n");
    await git(a, "add", ".");
    await git(a, "commit", "-q", "-m", "feat");
    await git(a, "remote", "add", "peer", b);
    await git(a, "push", "-q", "peer", "feat");
    await git(b, "remote", "add", "peer", a);
    await git(b, "fetch", "-q", "peer");
    const r = await cli(await ledger("finished"));
    assertEquals(
      r.stdout,
      `kept ${cache}/lane-1: holds the git checkout ${a} (commits no remote has)\nkept ${cache}/lane-2: holds the git checkout ${b} (commits no remote has)\nfreed 0B\n`,
    );
  });
});

test("a commit only a tag holds keeps its folder", async () => {
  await withFixture(async ({ cli, cache, ledger, main }) => {
    const clone = join(cache, "lane-1", "repo");
    await mkdir(join(cache, "lane-1"), { recursive: true });
    await git(main, "clone", "-q", main, clone);
    await git(clone, "switch", "-q", "--detach");
    await writeFile(join(clone, "t.txt"), "t\n");
    await git(clone, "add", ".");
    await git(clone, "commit", "-q", "-m", "tagged");
    await git(clone, "tag", "baseline");
    await git(clone, "switch", "-q", "main");
    const r = await cli(await ledger("finished"));
    assertEquals(
      r.stdout,
      `kept ${cache}/lane-1: holds the git checkout ${clone} (commits no remote has)\nfreed 0B\n`,
    );
  });
});

test("the user's git config is left out when reading a checkout", async () => {
  await withFixture(async ({ cache, ledger, main, base, home }) => {
    const clone = join(cache, "lane-1", "repo");
    await mkdir(join(cache, "lane-1"), { recursive: true });
    await git(main, "clone", "-q", main, clone);
    await writeFile(join(clone, ".git", "info", "attributes"), "* filter=g\n");
    await utimes(join(clone, "a.txt"), 1e9, 1e9);
    const global = join(base, "gitconfig");
    await writeFile(
      global,
      `[filter "g"]\n\tclean = touch ${base}/ran-global && cat\n`,
    );
    const r = await run(process.execPath, [
      ...BUN_FLAGS,
      SCRIPT,
      "--ledger",
      await ledger("finished"),
    ], {
      cwd: main,
      env: { ...GIT_ENV, HOME: home, GIT_CONFIG_GLOBAL: global },
    });
    assertMatch(r.stdout, new RegExp(`^removed ${cache}/lane-1 `));
    assert(!existsSync(join(base, "ran-global")));
  });
});

test("a missing object is not fetched through the repository's own command", async () => {
  await withFixture(async ({ cli, cache, ledger, main, base }) => {
    const clone = join(cache, "lane-1", "repo");
    await mkdir(join(cache, "lane-1"), { recursive: true });
    await git(main, "clone", "-q", main, clone);
    await writeFile(join(clone, "b.txt"), "b\n");
    await git(clone, "add", ".");
    await git(clone, "commit", "-q", "-m", "local");
    const head = (await git(clone, "rev-parse", "HEAD")).trim();
    await rm(join(clone, ".git", "objects", head.slice(0, 2), head.slice(2)));
    await git(clone, "config", "core.repositoryformatversion", "1");
    await git(clone, "config", "extensions.partialClone", "origin");
    await git(clone, "config", "remote.origin.promisor", "true");
    await git(
      clone,
      "config",
      "remote.origin.uploadpack",
      `touch ${base}/ran-upload; git-upload-pack`,
    );
    const r = await cli(await ledger("finished"));
    assertMatch(
      r.stdout,
      new RegExp(
        `^kept ${cache}/lane-1: holds the git checkout ${clone} \\(git `,
      ),
    );
    assert(!existsSync(join(base, "ran-upload")));
  });
});

test("a clone in an ignored folder of a clean worktree keeps both", async () => {
  await withFixture(async ({ cli, cache, ledger, main }) => {
    const wt = join(cache, "lane-1", "base");
    await mkdir(join(cache, "lane-1"), { recursive: true });
    await git(main, "worktree", "add", "-q", "--detach", wt);
    const dep = join(wt, "build", "dep");
    await mkdir(join(wt, "build"));
    await git(main, "clone", "-q", main, dep);
    await writeFile(join(dep, "a.txt"), "changed\n");
    const r = await cli(await ledger("finished"));
    assertEquals(
      r.stdout,
      `kept ${cache}/lane-1: holds the git checkout ${dep} (1 uncommitted ( M a.txt))\nfreed 0B\n`,
    );
    assert(existsSync(join(wt, ".git")));
  });
});

test("a repository's own fsmonitor hook and filters never run", async () => {
  await withFixture(async ({ cli, cache, ledger, main, base }) => {
    const hook = join(base, "hook.sh");
    await writeFile(hook, `#!/bin/sh\ntouch ${base}/ran-$1\n`);
    await chmod(hook, 0o755);
    for (const lane of ["lane-1", "lane-2"]) {
      await mkdir(join(cache, lane), { recursive: true });
      await git(main, "clone", "-q", main, join(cache, lane, "repo"));
    }
    const hooked = join(cache, "lane-1", "repo");
    await git(hooked, "config", "core.fsmonitor", hook);
    await writeFile(
      join(hooked, ".git", "hooks", "post-index-change"),
      `#!/bin/sh
${hook} index
`,
    );
    await chmod(join(hooked, ".git", "hooks", "post-index-change"), 0o755);
    await utimes(join(hooked, "a.txt"), 1e9, 1e9);
    const filtered = join(cache, "lane-2", "repo");
    await git(filtered, "config", "filter.x.clean", `${hook} filter`);
    await writeFile(
      join(filtered, ".git", "info", "attributes"),
      "* filter=x\n",
    );
    const r = await cli(await ledger("finished"));
    const lines = r.stdout.trim().split("\n");
    assertMatch(lines[0] ?? "", new RegExp(`^removed ${cache}/lane-1 `));
    assertEquals(
      lines[1],
      `kept ${cache}/lane-2: holds the git checkout ${filtered} (its git config defines filter.x.clean, which git status would run)`,
    );
    assert(!existsSync(join(base, "ran-filter")));
    assert(!existsSync(join(base, "ran-2")));
    assert(!existsSync(join(base, "ran-index")));
  });
});

test("a clean clone with a submodule is removed", async () => {
  await withFixture(async ({ cli, cache, ledger, main, base }) => {
    const lib = join(base, "lib");
    await git(base, "init", "-q", "-b", "main", lib);
    await writeFile(join(lib, "s.txt"), "s\n");
    await git(lib, "add", ".");
    await git(lib, "commit", "-q", "-m", "s");
    await git(
      main,
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      lib,
      "lib",
    );
    await git(main, "commit", "-q", "-m", "lib");
    await mkdir(join(cache, "lane-1"), { recursive: true });
    await git(
      main,
      "-c",
      "protocol.file.allow=always",
      "clone",
      "-q",
      "--recurse-submodules",
      main,
      join(cache, "lane-1", "repo"),
    );
    const r = await cli(await ledger("finished"));
    assertMatch(r.stdout, new RegExp(`^removed ${cache}/lane-1 `));
    assert(!existsSync(cache));
  });
});

test("a submodule that does not record its work tree keeps its folder", async () => {
  await withFixture(async ({ cli, cache, ledger, main, base }) => {
    const lib = join(base, "lib");
    await git(base, "init", "-q", "-b", "main", lib);
    await writeFile(join(lib, "s.txt"), "s\n");
    await git(lib, "add", ".");
    await git(lib, "commit", "-q", "-m", "s");
    await git(
      main,
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      lib,
      "lib",
    );
    await git(main, "commit", "-q", "-m", "lib");
    const sup = join(cache, "lane-1", "repo");
    await mkdir(join(cache, "lane-1"), { recursive: true });
    await git(
      main,
      "-c",
      "protocol.file.allow=always",
      "clone",
      "-q",
      "--recurse-submodules",
      main,
      sup,
    );
    await git(join(sup, "lib"), "config", "--unset", "core.worktree");
    const r = await cli(await ledger("finished"));
    assertEquals(
      r.stdout,
      `kept ${cache}/lane-1: holds the git checkout ${sup}/lib (its repository does not record where its main worktree is)\nfreed 0B\n`,
    );
  });
});

test("a submodule's filter never runs", async () => {
  await withFixture(async ({ cli, cache, ledger, main, base }) => {
    const sup = join(cache, "lane-1", "repo");
    await mkdir(join(cache, "lane-1"), { recursive: true });
    await git(main, "clone", "-q", main, sup);
    const lib = join(base, "lib");
    await git(base, "init", "-q", "-b", "main", lib);
    await writeFile(join(lib, "s.txt"), "s\n");
    await git(lib, "add", ".");
    await git(lib, "commit", "-q", "-m", "s");
    await git(
      sup,
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      lib,
      "lib",
    );
    await git(sup, "commit", "-q", "-m", "lib");
    const sub = join(sup, "lib");
    await git(sub, "config", "filter.x.clean", `touch ${base}/ran-sub; cat`);
    await writeFile(
      join(sup, ".git", "modules", "lib", "info", "attributes"),
      "* filter=x\n",
    );
    await utimes(join(sub, "s.txt"), 1e9, 1e9);
    const r = await cli(await ledger("finished"));
    assertMatch(r.stdout, /^kept .*\/lane-1: holds the git checkout .*\n/);
    assert(!existsSync(join(base, "ran-sub")));
  });
});

test("a file git status does not compare keeps its checkout's folder", async () => {
  await withFixture(async ({ cli, cache, ledger, main }) => {
    const clone = join(cache, "lane-1", "repo");
    await mkdir(join(cache, "lane-1"), { recursive: true });
    await git(main, "clone", "-q", main, clone);
    await git(clone, "update-index", "--assume-unchanged", "a.txt");
    await writeFile(join(clone, "a.txt"), "hidden edit\n");
    const r = await cli(await ledger("finished"));
    assertEquals(
      r.stdout,
      `kept ${cache}/lane-1: holds the git checkout ${clone} (1 files git status does not compare (h a.txt))\nfreed 0B\n`,
    );
  });
});

test("a clone with a worktree outside the cache keeps its folder", async () => {
  await withFixture(async ({ cli, cache, ledger, main, base }) => {
    const clone = join(cache, "lane-1", "repo");
    await mkdir(join(cache, "lane-1"), { recursive: true });
    await git(main, "clone", "-q", main, clone);
    const wt = join(base, "clone-wt");
    await git(clone, "worktree", "add", "-q", "--detach", wt);
    const r = await cli(await ledger("finished"));
    assertEquals(
      r.stdout,
      `kept ${cache}/lane-1: holds the git checkout ${clone} (the repository of the worktree ${wt})\nfreed 0B\n`,
    );
  });
});

test("a git directory without a work tree beside it keeps its folder", async () => {
  await withFixture(async ({ cli, cache, ledger, main, base }) => {
    const outside = join(base, "outside-wt");
    await mkdir(join(cache, "lane-1"), { recursive: true });
    await git(
      base,
      "clone",
      "-q",
      "--separate-git-dir",
      join(cache, "lane-1", "g.git"),
      main,
      outside,
    );
    await git(
      outside,
      "worktree",
      "add",
      "-q",
      "--detach",
      join(cache, "lane-1", "wt"),
    );
    const r = await cli(await ledger("finished"));
    assertEquals(
      r.stdout,
      `kept ${cache}/lane-1: holds the git repository ${cache}/lane-1/g.git, which has no work tree beside it\nfreed 0B\n`,
    );
  });
});

test("a checkout whose recorded work tree is outside the cache keeps its folder", async () => {
  await withFixture(async ({ cli, cache, ledger, main, base }) => {
    const clone = join(cache, "lane-1", "repo");
    await mkdir(join(cache, "lane-1"), { recursive: true });
    await git(main, "clone", "-q", main, clone);
    const outside = join(base, "outside-wt");
    await mkdir(outside);
    await writeFile(join(outside, "a.txt"), "a\n");
    await writeFile(join(outside, ".gitignore"), "target\nbuild/\n");
    await git(clone, "config", "core.worktree", outside);
    const r = await cli(await ledger("finished"));
    assertEquals(
      r.stdout,
      `kept ${cache}/lane-1: holds the git checkout ${clone} (the repository of the worktree ${outside})\nfreed 0B\n`,
    );
  });
});

test("a bare repository keeps its folder though all of it is pushed", async () => {
  await withFixture(async ({ cli, cache, ledger, main }) => {
    const repo = join(cache, "lane-1", "r.git");
    await mkdir(join(cache, "lane-1"), { recursive: true });
    await git(main, "init", "-q", "--bare", repo);
    await git(repo, "remote", "add", "origin", main);
    await git(repo, "fetch", "-q", "origin");
    const r = await cli(await ledger("finished"));
    assertEquals(
      r.stdout,
      `kept ${cache}/lane-1: holds the git repository ${repo}, which has no work tree beside it\nfreed 0B\n`,
    );
  });
});

test("a folder that is itself a clean worktree is reported removed", async () => {
  await withFixture(async ({ cli, cache, ledger, main }) => {
    await git(main, "worktree", "add", "-q", "--detach", join(cache, "base"));
    const r = await cli(await ledger("finished"));
    assertMatch(
      r.stdout,
      new RegExp(`^removed ${cache}/base \\(\\d+K\\)\nfreed \\d+K\n$`),
    );
    assert(!existsSync(cache));
  });
});

test("a kept folder keeps the modes of its directories", async () => {
  await withFixture(async ({ cli, cache, ledger, main }) => {
    const clone = join(cache, "lane-1", "repo");
    await mkdir(join(cache, "lane-1"), { recursive: true });
    await git(main, "clone", "-q", main, clone);
    await writeFile(join(clone, "a.txt"), "changed\n");
    await mkdir(join(cache, "lane-1", "ro"));
    await chmod(join(cache, "lane-1", "ro"), 0o555);
    const r = await cli(await ledger("finished"));
    assertMatch(r.stdout, /^kept /);
    assertEquals(statSync(join(cache, "lane-1", "ro")).mode & 0o777, 0o555);
  });
});

test("outside a repository the run is refused before anything is removed", async () => {
  await withFixture(async ({ cli, cache, ledger, base }) => {
    await fill(join(cache, "lane-1"));
    const r = await cli(await ledger("finished"), base);
    assertEquals(r.code, 2);
    assertMatch(r.stderr, /^refused: cannot list this directory's worktrees/);
    assert(existsSync(join(cache, "lane-1", "f")));
  });
});

test("a run that left no cache frees nothing", async () => {
  await withFixture(async ({ cli, cache, ledger }) => {
    await rm(cache, { recursive: true });
    const r = await cli(await ledger("finished"));
    assertEquals(r.code, 0);
    assertEquals(r.stdout, "freed 0B\n");
  });
});

test("usage errors exit 2", async () => {
  await withFixture(async ({ main }) => {
    for (const args of [[], ["--ledger"], ["x.autopilot.md"]]) {
      const r = await run(process.execPath, [...BUN_FLAGS, SCRIPT, ...args], {
        cwd: main,
      });
      assertEquals(r.code, 2, args.join(" "));
      assertEquals(r.stderr, "usage: remove-run-cache.ts --ledger <path>\n");
    }
  });
});
