#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null
// Removes the folders a closed autopilot run left in its cache, ~/.cache/autopilot/<run>/,
// and lists the ones something may still use.
// Usage: remove-run-cache.ts --ledger <path>   (from the repository's directory)

import { type Dirent, existsSync } from "node:fs";
import {
  chmod,
  lstat,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  rmdir,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { run } from "../../../../agents/lib/proc.ts";
import {
  firstLine,
  IN_PROGRESS,
  parseWorktreeList,
  removeCleanWorktrees,
} from "./remove-clean-worktrees.ts";

export type Outcome =
  | { path: string; removed: true; bytes: number }
  | { path: string; removed: false; reason: string };

export class Refused extends Error {}

const LEDGER_NAME = /^(\d{8}T\d{4}-.+)\.autopilot\.md$/;
// A cache link sits where the build output goes: the worktree's top or a package below it.
const LINK_DEPTH = 3;
const SKIP = new Set([".git", "node_modules"]);

const within = (path: string, dir: string) =>
  path === dir || path.startsWith(dir + sep);

export function runCacheOf(ledger: string, home: string): string {
  const m = LEDGER_NAME.exec(basename(ledger));
  if (!m?.[1]) {
    throw new Refused(
      `${ledger} is not named YYYYMMDDTHHmm-<slug>.autopilot.md`,
    );
  }
  return join(home, ".cache", "autopilot", m[1]);
}

type Worktree = { path: string; real: string };

async function worktrees(): Promise<Worktree[]> {
  const list = await run("git", ["worktree", "list", "--porcelain", "-z"]);
  if (list.code !== 0) {
    throw new Refused(
      `cannot list this directory's worktrees: ${list.stderr.trim()}`,
    );
  }
  const found = await Promise.all(
    parseWorktreeList(list.stdout).map(async (e) => {
      const real = await realpath(e.path).catch(() => null);
      return real === null ? null : { path: e.path, real };
    }),
  );
  return found.filter((e) => e !== null);
}

type Link = { link: string; target: string };

// Symlinks under `dir` (not following any) whose target lies in one of `roots`.
async function linksInto(
  dir: string,
  roots: string[],
  depth = 1,
): Promise<Link[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: Link[] = [];
  for (const e of entries) {
    const path = join(dir, e.name);
    if (e.isSymbolicLink()) {
      const text = await readlink(path).catch(() => null);
      if (text === null) continue;
      // The real path catches a link written through another name of the same folder.
      const target = await realpath(path).catch(() =>
        resolve(dirname(path), text)
      );
      if (roots.some((r) => within(target, r))) {
        found.push({ link: path, target });
      }
    } else if (e.isDirectory() && depth < LINK_DEPTH && !SKIP.has(e.name)) {
      found.push(...(await linksInto(path, roots, depth + 1)));
    }
  }
  return found;
}

type Scan = {
  bytes: number;
  /** Links seen so far of each file with more than one, by inode. */
  links: Map<number, number>;
  /** Directories rm cannot empty until their owner may write them, with their mode. */
  locked: [string, number][];
  checkouts: string[];
  /** Git directories outside any .git: a bare repository, or one made with --separate-git-dir. */
  repos: string[];
  /** A mount point or a directory that cannot be read: what lies past it is unknown. */
  opaque: string | null;
};

// Adds up the space and finds the git checkouts, the other file systems, and the
// directories to open before rm. A file with hard links frees its space only with its
// last link, so it counts once, when all its links are inside: Cargo links each build
// output into deps/ as well.
async function scan(
  path: string,
  dev: number,
  into: Scan,
  inGit = false,
): Promise<void> {
  const st = await lstat(path);
  if (st.dev !== dev) {
    into.opaque ??= `another file system is mounted at ${path}`;
    return;
  }
  if (st.isDirectory() || st.nlink < 2) {
    into.bytes += st.blocks * 512;
  } else {
    const seen = (into.links.get(st.ino) ?? 0) + 1;
    into.links.set(st.ino, seen);
    if (seen === st.nlink) into.bytes += st.blocks * 512;
  }
  if (!st.isDirectory()) return;
  if ((st.mode & 0o500) !== 0o500) {
    await chmod(path, (st.mode & 0o7777) | 0o700);
  }
  if ((st.mode & 0o200) === 0) into.locked.push([path, st.mode & 0o7777]);
  const names = await readdir(path).catch(() => null);
  if (names === null) {
    into.opaque ??= `cannot read ${path}`;
    return;
  }
  if (names.includes(".git")) into.checkouts.push(path);
  if (!inGit && ["HEAD", "objects", "refs"].every((n) => names.includes(n))) {
    into.repos.push(path);
  }
  for (const name of names) {
    await scan(join(path, name), dev, into, inGit || name === ".git");
  }
}

// A remote whose URL is a path in the run's cache may go with it, so having a commit
// proves nothing: two clones in two folders can each be the other's remote.
async function remotesOutside(
  git: (...args: string[]) => ReturnType<typeof run>,
  checkout: string,
  root: string,
): Promise<string[]> {
  const urls = await git(
    "config",
    "--local",
    "--get-regexp",
    "^remote\\..*\\.url$",
  );
  const names: string[] = [];
  for (const line of urls.stdout.split("\n").filter(Boolean)) {
    const [key = "", url = ""] = line.split(/ (.*)/s);
    const path = url.startsWith("file://")
      ? url.slice("file://".length)
      : /^[^/]*:/.test(url)
      ? null
      : resolve(checkout, url);
    const real = path === null ? null : await realpath(path).catch(() => path);
    if (real === null || !within(real, root)) {
      names.push(key.slice("remote.".length, -".url".length));
    }
  }
  return names;
}

// What removing the checkout would lose: what remove-clean-worktrees.ts counts as work,
// and, when its repository lies in the folder too, every ref but the remote ones, which
// holds the stash and the HEAD of each of its worktrees.
async function workIn(
  checkout: string,
  folder: string,
  root: string,
): Promise<string | null> {
  // A download unpacked here is nobody's code, and its git config or hooks can name a
  // command git runs: an fsmonitor hook, a hook on the index status rewrites, the clean
  // filter of a file whose stat changed (also the user's own, git-lfs, which reads its
  // extensions from the repository), the upload-pack that fetches a missing object. Those
  // are off, the user's config is left out, and a repository defining a filter is not read.
  const git = (...args: string[]) =>
    run(
      "git",
      [
        "-C",
        checkout,
        "--no-optional-locks",
        "--no-lazy-fetch",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } },
    );
  for (const scope of ["--local", "--worktree"]) {
    const filters = await git(
      "config",
      scope,
      "--includes",
      "--name-only",
      "--get-regexp",
      "^filter\\.",
    );
    if (filters.code === 0 && filters.stdout.trim() !== "") {
      return `its git config defines ${
        firstLine(filters.stdout)
      }, which git status would run`;
    }
  }
  // A submodule has a .git of its own, so the scan checks it by itself; "none" would have
  // status read the submodule's config from inside it.
  const status = await git(
    "status",
    "--porcelain",
    "--untracked-files=normal",
    "--ignore-submodules=dirty",
  );
  if (status.code !== 0) {
    return `git status failed: ${firstLine(status.stderr)}`;
  }
  const changes = status.stdout.split("\n").filter(Boolean);
  if (changes.length > 0) {
    return `${changes.length} uncommitted (${changes[0]})`;
  }
  const flagged = await git("ls-files", "-v");
  if (flagged.code !== 0) {
    return `git ls-files failed: ${firstLine(flagged.stderr)}`;
  }
  const hidden = flagged.stdout.split("\n").filter((l) =>
    /^([a-z]|S) /.test(l)
  );
  if (hidden.length > 0) {
    return `${hidden.length} files git status does not compare (${hidden[0]})`;
  }
  for (const marker of IN_PROGRESS) {
    const p = await git(
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      marker,
    );
    if (p.code === 0 && existsSync(p.stdout.trim())) {
      return `${marker} in progress`;
    }
  }
  const common = await git(
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  );
  if (common.code !== 0) {
    return `git rev-parse failed: ${firstLine(common.stderr)}`;
  }
  const repo = await realpath(common.stdout.trim()).catch(() =>
    common.stdout.trim()
  );
  const pushed = (await remotesOutside(git, checkout, root)).flatMap((r) => [
    `--remotes=${r}`,
  ]);
  const not = pushed.length > 0 ? ["--not", ...pushed] : [];
  if (!within(repo, folder)) {
    const head = await git("rev-parse", "-q", "--verify", "HEAD");
    if (head.code !== 0) return null;
    const ahead = await git("rev-list", "-n1", "HEAD", ...not);
    if (ahead.code !== 0) {
      return `git rev-list failed: ${firstLine(ahead.stderr)}`;
    }
    return ahead.stdout.trim() === "" ? null : "commits no remote has";
  }
  const stash = await git("rev-parse", "-q", "--verify", "refs/stash");
  if (stash.code === 0) return "a stash";
  const ahead = await git(
    "rev-list",
    "-n1",
    "--all",
    ...not,
  );
  if (ahead.code !== 0) {
    return `git rev-list failed: ${firstLine(ahead.stderr)}`;
  }
  if (ahead.stdout.trim() !== "") return "commits no remote has";
  const list = await git("worktree", "list", "--porcelain", "-z");
  if (list.code !== 0) {
    return `git worktree list failed: ${firstLine(list.stderr)}`;
  }
  for (const e of parseWorktreeList(list.stdout).slice(1)) {
    const real = await realpath(e.path).catch(() => null);
    if (real !== null && !within(real, folder)) {
      return `the repository of the worktree ${e.path}`;
    }
  }
  const main = await mainWorktreeOf(git, repo);
  if (main === undefined) {
    return "its repository does not record where its main worktree is";
  }
  if (!within(main, folder)) {
    return `the repository of the worktree ${main}`;
  }
  return null;
}

// git worktree list names the main worktree by dropping /.git from the repository's path,
// which misses the files of a repository kept apart from them (clone --separate-git-dir, a
// submodule): those are at core.worktree, or where the repository keeps no record of them.
// undefined when unknown.
async function mainWorktreeOf(
  git: (...args: string[]) => ReturnType<typeof run>,
  repo: string,
): Promise<string | undefined> {
  const tree = await git("config", "--local", "--get", "core.worktree");
  if (tree.code === 0) {
    const path = resolve(repo, tree.stdout.trim());
    return await realpath(path).catch(() => path);
  }
  return basename(repo) === ".git" ? dirname(repo) : undefined;
}

export function human(bytes: number): string {
  const units = ["B", "K", "M", "G", "T"];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${i >= 3 ? n.toFixed(1) : Math.round(n)}${units[i]}`;
}

// One folder at a time, each outcome printed as it is known: a run cut short by a
// timeout still reports what it removed, and running it again goes on from there.
export async function* removeRunCache(
  ledger: string,
  home: string = homedir(),
): AsyncGenerator<Outcome> {
  const root = runCacheOf(ledger, home);
  const status = /^Status:\s*(\S+)/m.exec(await readFile(ledger, "utf8"))?.[1];
  if (status !== "finished" && status !== "parked") {
    throw new Refused(
      `the ledger's Status is ${status ?? "missing"}: the run is not closed`,
    );
  }
  // Only the parent is resolved: a run folder that is itself a link would have the
  // removal empty whatever it points at.
  const parent = await realpath(dirname(root)).catch(() => null);
  if (parent === null) return;
  const realRoot = join(parent, basename(root));
  const top = await lstat(realRoot).catch(() => null);
  if (top === null) return;
  if (!top.isDirectory()) {
    throw new Refused(`${realRoot} is a link or a file, not the run's folder`);
  }
  const roots = [...new Set([root, realRoot])];

  const all = await worktrees();
  const around = all.find((w) => within(realRoot, w.real));
  if (around) {
    throw new Refused(`${realRoot} lies in the worktree ${around.path}`);
  }
  // Links from worktrees in the cache count too, from one that is about to go included,
  // so that the order of the folders does not matter.
  const links: Link[] = (await Promise.all(
    all.map((w) => linksInto(w.real, roots)),
  )).flat();
  const names = (await readdir(realRoot)).sort();
  if (names.includes(".git")) {
    throw new Refused(`${realRoot} is a git checkout, not the run's folder`);
  }
  const linkInto = (name: string) =>
    links.find((l) =>
      !within(l.link, join(realRoot, name)) &&
      (roots.includes(l.target) ||
        roots.some((r) => within(l.target, join(r, name))))
    );

  // A worktree made inside the cache goes the way a unit worktree does: removed when it
  // holds no work. The folder is scanned first, because git worktree remove takes the
  // ignored files with it, a clone among them included.
  const registered = new Set(all.map((w) => w.real));
  for (const name of names) {
    const path = join(realRoot, name);
    const link = linkInto(name);
    if (link) {
      yield { path, removed: false, reason: `linked from ${link.link}` };
      continue;
    }
    try {
      const found: Scan = {
        bytes: 0,
        links: new Map(),
        locked: [],
        checkouts: [],
        repos: [],
        opaque: null,
      };
      await scan(path, top.dev, found);
      let reason = found.opaque ??
        (found.repos[0] === undefined
          ? null
          : `holds the git repository ${
            found.repos[0]
          }, which has no work tree beside it`);
      for (const c of found.checkouts) {
        if (reason) break;
        if (registered.has(c)) continue;
        const work = await workIn(c, path, realRoot);
        if (work) reason = `holds the git checkout ${c} (${work})`;
      }
      if (!reason) {
        const inside = all.filter((w) => within(w.real, path));
        for await (const o of removeCleanWorktrees(inside.map((w) => w.path))) {
          if (!o.removed) {
            reason ??= `holds the worktree ${o.path} (${o.reason})`;
          }
        }
      }
      if (reason) {
        yield { path, removed: false, reason };
        continue;
      }
      // rm cannot delete an entry of a directory its owner may not write; one inside a
      // worktree removed just now is gone.
      for (const [dir, mode] of found.locked) {
        await chmod(dir, mode | 0o700).catch(() => {});
      }
      await rm(path, { recursive: true, force: true });
      yield { path, removed: true, bytes: found.bytes };
    } catch (e) {
      yield {
        path,
        removed: false,
        reason: `failed: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
  }
  if ((await readdir(realRoot)).length === 0) await rmdir(realRoot);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== "--ledger" || !args[1]) {
    console.error("usage: remove-run-cache.ts --ledger <path>");
    process.exit(2);
  }
  let freed = 0;
  try {
    for await (const o of removeRunCache(resolve(args[1]))) {
      if (o.removed) freed += o.bytes;
      console.log(
        o.removed
          ? `removed ${o.path} (${human(o.bytes)})`
          : `kept ${o.path}: ${o.reason}`,
      );
    }
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    console.error(`refused: ${e.message}`);
    process.exit(2);
  }
  console.log(`freed ${human(freed)}`);
}
