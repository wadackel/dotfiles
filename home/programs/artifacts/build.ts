#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null

// Bundles the host and sheet browser assets into the host's web directory.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { run } from "../agents/lib/proc.ts";

const BUN_FLAGS = ["--no-env-file", "--no-install", "--config=/dev/null"];
const ROOT = join(import.meta.dirname, "../../..");
const OUT_DIR = process.env.ARTIFACT_WEB_DIR ||
  join(homedir(), ".local/share/artifact-host/web");

async function build(entry: string): Promise<void> {
  const result = await run(
    process.execPath,
    [
      ...BUN_FLAGS,
      "build",
      join(ROOT, "home/programs/artifacts/browser", entry),
      "--outdir",
      OUT_DIR,
      "--target",
      "browser",
      "--minify",
      "--define",
      'process.env.NODE_ENV="production"',
    ],
    { cwd: ROOT },
  );
  if (result.code !== 0) {
    process.stderr.write(result.stdout + result.stderr);
    throw new Error(`bun build ${entry} exited ${result.code}`);
  }
}

// @fortune-sheet/core builds row insert/delete calls with new Function(), which
// the sheet page CSP blocks. Replace those three calls with spread operations.
function patchFortuneSheetSheet(file: string): void {
  const code = readFileSync(file, "utf8");
  const patched = code.replace(
    /Function\("d","return d\.unshift\("\.concat\(([^;]+?)\.join\(","\),"\)"\)\)\(([^;]+?)\)/g,
    (_, values: string, target: string) =>
      `${target}.unshift(...(${values}).map(s => JSON.parse(s)))`,
  ).replace(
    /Function\("d","return d\.splice\("\.concat\(([^;]+?),", 0, "\)\.concat\(([^;]+?)\.join\(","\),"\)"\)\)\(([^;]+?)\)/g,
    (_, index: string, values: string, target: string) =>
      `${target}.splice(${index}, 0, ...(${values}).map(s => JSON.parse(s)))`,
  );
  if (/Function\("d",/.test(patched)) {
    throw new Error(
      `artifact build could not remove dynamic Function calls from ${file}`,
    );
  }
  if (patched !== code) writeFileSync(file, patched);
}

mkdirSync(OUT_DIR, { recursive: true });
await build("host.ts");
await build("sheet.tsx");
patchFortuneSheetSheet(join(OUT_DIR, "sheet.js"));
console.log(`artifact web assets built in ${OUT_DIR}`);
