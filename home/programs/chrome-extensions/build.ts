#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null
/**
 * Builds the named extensions into <out>/<name> for Chrome's "Load unpacked",
 * and removes any other directory under <out> that it built earlier, so a
 * machine keeps only the extensions its profile lists.
 *
 * An extension directory holds manifest.json, src/*.ts (each one an entry,
 * bundled to <name>.js; shared modules go in src/lib/), and an optional
 * static/ copied as is.
 *
 * Usage: build.ts --out <dir> [name...]
 */
import {
  access,
  cp,
  mkdir,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { run } from "../agents/lib/proc.ts";

const here = import.meta.dirname;
const root = join(here, "../../..");
// Marks a directory this script built; anything else under <out> is left alone.
const MARKER = ".built-by-dotfiles";
const bunFlags = ["--no-env-file", "--no-install", "--config=/dev/null"];

const exists = (path: string) => access(path).then(() => true, () => false);

async function runOrThrow(args: string[]): Promise<void> {
  const result = await run(process.execPath, [...bunFlags, ...args], {
    cwd: root,
  });
  if (result.code !== 0) {
    throw new Error(`${args.join(" ")}\n${result.stdout}${result.stderr}`);
  }
}

async function build(name: string, out: string): Promise<void> {
  const src = join(here, name);
  // The bundler does not look at types, so a type error would otherwise ship.
  await runOrThrow([
    join(root, "node_modules/typescript/bin/tsc"),
    "--noEmit",
    "-p",
    join(src, "tsconfig.json"),
  ]);

  const entries = (await readdir(join(src, "src"), { withFileTypes: true }))
    .filter((e) =>
      e.isFile() && e.name.endsWith(".ts") && !e.name.endsWith("_test.ts")
    )
    .map((e) => join(src, "src", e.name));

  const tmp = join(out, `.${name}.tmp`);
  await rm(tmp, { recursive: true, force: true });
  await runOrThrow([
    "build",
    "--target=browser",
    "--format=esm",
    `--outdir=${tmp}`,
    ...entries,
  ]);
  if (await exists(join(src, "static"))) {
    await cp(join(src, "static"), tmp, { recursive: true });
  }
  await cp(join(src, "manifest.json"), join(tmp, "manifest.json"));
  await writeFile(join(tmp, MARKER), "");
  await rm(join(out, name), { recursive: true, force: true });
  await rename(tmp, join(out, name));
}

const { values, positionals: names } = parseArgs({
  options: { out: { type: "string" } },
  allowPositionals: true,
});
if (!values.out) {
  console.error("usage: build.ts --out <dir> [name...]");
  process.exit(2);
}
const out = values.out;
await mkdir(out, { recursive: true });
for (const entry of await readdir(out, { withFileTypes: true })) {
  if (!entry.isDirectory() || names.includes(entry.name)) continue;
  const dir = join(out, entry.name);
  if (await exists(join(dir, MARKER))) {
    await rm(dir, { recursive: true, force: true });
  }
}
for (const name of names) await build(name, out);
