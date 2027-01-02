#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null

// Bundles the host and sheet browser assets into the host's web directory.

import { mkdirSync } from "node:fs";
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

mkdirSync(OUT_DIR, { recursive: true });
await build("host.ts");
await build("sheet.tsx");
console.log(`artifact web assets built in ${OUT_DIR}`);
