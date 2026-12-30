#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null

// Builds the Agentower binary that prefix+e runs. The activation in ../default.nix
// and a build by hand both go through here. Exits 1 when the source does not
// type-check or compile, 3 when the fresh binary does not start; either way the
// installed binary stays as it was.

import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { run } from "../../agents/lib/proc.ts";

const BUN_FLAGS = ["--no-env-file", "--no-install", "--config=/dev/null"];

// --bytecode parses the module graph at build time (first paint 55ms → 39ms); it
// defaults to CommonJS and the entry uses top-level await, hence --format=esm.
// NODE_ENV picks React's production build: --compile alone ships the development
// one. DEV: ink loads react-devtools when it is "true" in the environment.
export const COMPILE_FLAGS = [
  "--compile",
  "--minify",
  "--bytecode",
  "--format=esm",
  "--define",
  'process.env.NODE_ENV="production"',
  "--define",
  'process.env.DEV="false"',
  // The popup opens in the pane's directory, where the binary would otherwise run
  // a bunfig.toml preload and load the .env.
  "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig",
];

const SOURCE_DIRS = [
  "home/programs/tmux/agentower",
  "home/programs/tmux/shared",
];
const OTHER_INPUTS = [
  "home/programs/agents/lib/proc.ts",
  "home/programs/agents/memo/summary-cache.ts",
  "bun.lock",
  "tsconfig.json",
  "home/programs/tmux/agentower/tsconfig.json",
];
// They never reach the binary, and a rebuild costs seconds.
const NOT_BUILT =
  /(_test\.tsx?|\/agentower_e2e_harness\.ts|\/agentower-bench\.ts)$/;

/** The files that decide the binary, relative to `root`, this script included. */
export async function buildInputs(root: string): Promise<string[]> {
  const sources: string[] = [];
  for (const dir of SOURCE_DIRS) {
    for (const name of await readdir(join(root, dir))) {
      const rel = `${dir}/${name}`;
      if (/\.tsx?$/.test(name) && !NOT_BUILT.test(rel)) sources.push(rel);
    }
  }
  return [...sources.sort(), ...OTHER_INPUTS];
}

async function stampOf(root: string): Promise<string> {
  const hash = createHash("sha256");
  for (const rel of await buildInputs(root)) {
    hash.update(`${rel}\0`).update(await readFile(join(root, rel)));
  }
  // The binary embeds the runtime.
  return `${hash.digest("hex")} ${realpathSync(process.execPath)}\n`;
}

async function bun(args: string[]): Promise<void> {
  const r = await run(process.execPath, [...BUN_FLAGS, ...args]);
  if (r.code !== 0) {
    process.stderr.write(r.stdout + r.stderr);
    throw new Error(`bun ${args[0]} exited ${r.code}`);
  }
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: { force: { type: "boolean" }, out: { type: "string" } },
  });
  const root = join(import.meta.dirname, "../../../..");
  // Absolute, because spawn looks a bare name up on PATH.
  const out = resolve(values.out ?? join(homedir(), ".local/share/agentower"));
  const binary = join(out, "agentower");
  const stampFile = join(out, ".src-hash");

  const stamp = await stampOf(root);
  const built = existsSync(binary) && existsSync(stampFile) &&
    await readFile(stampFile, "utf8") === stamp;
  if (built && !values.force) {
    console.log("agentower: up to date");
    return 0;
  }

  await mkdir(out, { recursive: true });
  const fresh = `${binary}.tmp.${process.pid}`;
  try {
    // Neither Bun nor its bundler looks at types. By path: `bun x tsc` outside the
    // project resolves an unrelated npm package of that name.
    await bun([
      join(root, "node_modules/typescript/bin/tsc"),
      "--noEmit",
      "-p",
      join(root, "home/programs/tmux/agentower/tsconfig.json"),
    ]);
    await bun([
      "build",
      ...COMPILE_FLAGS,
      "--outfile",
      fresh,
      join(root, "home/programs/tmux/agentower/agentower-main.ts"),
    ]);
    await chmod(fresh, 0o755);

    // macOS charges about half a second to the first exec of a new Mach-O of this
    // size, so it is paid here rather than by the next prefix+e. Exit 2 is main()'s
    // own guard on the missing TMUX: anything else means the graph did not evaluate.
    const { TMUX: _, ...env } = process.env as Record<string, string>;
    const failure = await run(fresh, [], { clearEnv: true, env }).then(
      (r) => r.code === 2 ? null : `exited ${r.code}, expected 2\n${r.stderr}`,
      // run() rejects when the system refuses to exec the file at all.
      (e) => `did not start: ${(e as Error).message}`,
    );
    if (failure !== null) {
      console.error(
        `agentower: kept the installed binary, the fresh one ${failure}`,
      );
      return 3;
    }
    await rename(fresh, binary);
    await writeFile(stampFile, stamp);
  } finally {
    await rm(fresh, { force: true });
  }
  console.log(`agentower: built ${binary}`);
  return 0;
}

if (import.meta.main) {
  process.exit(
    await main().catch((e) => {
      console.error(`agentower: ${(e as Error).message}`);
      return 1;
    }),
  );
}
