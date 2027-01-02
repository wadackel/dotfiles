#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null

// Every routine check of this repository in one command: the type check, the unit
// tests, and the flake checks (formatting, config-lint). Agentower's e2e suite is
// left to /agentower-verify. Prints only what failed.

import { availableParallelism } from "node:os";
import { join } from "node:path";
import { run } from "../lib/proc.ts";

const ROOT = join(import.meta.dirname, "../../../..");
const BUN_FLAGS = ["--no-env-file", "--no-install", "--config=/dev/null"];

async function gitFiles(...args: string[]): Promise<string[]> {
  const r = await run("git", ["ls-files", "--exclude-standard", ...args], {
    cwd: ROOT,
  });
  if (r.code !== 0) throw new Error(`git ls-files failed: ${r.stderr}`);
  return r.stdout.split("\n").filter((path) => path !== "");
}

/** Named by Git, because a directory would reach the shared skills twice, through their symlinks. */
async function unitTests(): Promise<string[]> {
  const files = await gitFiles(
    "--cached",
    "--others",
    "--deduplicate",
    "*_test.ts",
    "*_test.tsx",
  );
  return files.filter((path) => !path.endsWith("_e2e_test.ts"))
    .map((path) => `./${path}`);
}

const checks: Record<string, [string, string[]]> = {
  types: [process.execPath, [
    ...BUN_FLAGS,
    "node_modules/typescript/bin/tsc",
    "--noEmit",
  ]],
  "types-browser": [process.execPath, [
    ...BUN_FLAGS,
    "node_modules/typescript/bin/tsc",
    "--noEmit",
    "-p",
    "home/programs/artifacts/tsconfig.browser.json",
  ]],
  tests: [process.execPath, [
    ...BUN_FLAGS,
    "test",
    // Other sessions check at the same time: with a worker per core, three runs at
    // once pushed unrelated tests past bun's default limit of 5 s.
    `--parallel=${Math.ceil(availableParallelism() / 2)}`,
    "--timeout=30000",
    ...await unitTests(),
  ]],
  flake: ["nix", ["flake", "check"]],
};

const results = await Promise.all(
  Object.entries(checks).map(async ([name, [command, args]]) => {
    const started = Date.now();
    const r = await run(command, args, { cwd: ROOT });
    const output = (r.stdout + r.stderr).split("\n")
      .filter((line) => !line.startsWith("(pass)")).join("\n").trim();
    return {
      name,
      code: r.code,
      output,
      seconds: (Date.now() - started) / 1000,
    };
  }),
);

for (const { name, code, output } of results) {
  if (code !== 0) console.error(`== ${name} exited ${code}\n${output}\n`);
}
console.log(
  results.map((r) =>
    `${r.name} ${r.code === 0 ? "ok" : "FAILED"} ${r.seconds.toFixed(1)}s`
  ).join(", "),
);
// Not a failure: they can belong to another session at work in this checkout.
const untracked = await gitFiles("--others");
if (untracked.length > 0) {
  console.log(
    `flake did not see these untracked files; git add yours and run again: ${
      untracked.join(", ")
    }`,
  );
}
process.exit(results.some((r) => r.code !== 0) ? 1 : 0);
