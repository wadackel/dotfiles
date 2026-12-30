import { test } from "bun:test";
import { assert, assertEquals } from "@std/assert";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../agents/lib/proc.ts";
import { buildInputs, COMPILE_FLAGS } from "./build.ts";

const ROOT = join(import.meta.dirname, "../../../..");

test("the binary is built without bunfig.toml and .env autoload", () => {
  // The popup's working directory is the pane's, so any repository's. A compiled
  // Bun binary runs the preload named in a bunfig.toml there and loads its .env
  // unless both autoloads are turned off at build time.
  assert(COMPILE_FLAGS.includes("--no-compile-autoload-bunfig"));
  assert(COMPILE_FLAGS.includes("--no-compile-autoload-dotenv"));
});

test("every module the entry reaches decides whether to rebuild", async () => {
  // A module missing from the inputs would leave a stale binary behind prefix+e.
  const dir = await mkdtemp(join(tmpdir(), "agentower-build-test-"));
  let reached: string[];
  try {
    const metafile = join(dir, "meta.json");
    const built = await run(process.execPath, [
      "build",
      "--target=bun",
      `--metafile=${metafile}`,
      `--outdir=${dir}`,
      "home/programs/tmux/agentower/agentower-main.ts",
    ], { cwd: ROOT });
    assertEquals(built.code, 0, built.stderr);
    reached = Object.keys(JSON.parse(await readFile(metafile, "utf8")).inputs)
      .filter((path) => path.startsWith("home/"));
  } finally {
    await rm(dir, { recursive: true });
  }
  assert(reached.length > 8, `the bundle names only ${reached.length} modules`);
  const inputs = new Set(await buildInputs(ROOT));
  assertEquals(reached.filter((path) => !inputs.has(path)), []);
});
