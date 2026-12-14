#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null
/**
 * Builds the named extensions into <out>/<name> for Chrome's "Load unpacked",
 * and removes any other directory under <out> that it built earlier, so a
 * machine keeps only the extensions its profile lists.
 *
 * Usage: build.ts --out <dir> [name...]
 */
import {
  access,
  cp,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { run } from "../agents/lib/proc.ts";

const here = import.meta.dirname;
const root = join(here, "../../..");
// Marks a directory this script built; anything else under <out> is left alone.
const MARKER = ".built-by-dotfiles";
const bunFlags = ["--no-env-file", "--no-install", "--config=/dev/null"];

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
  const manifest = JSON.parse(
    await readFile(join(src, "manifest.json"), "utf8"),
  );
  const worker: string = manifest.background.service_worker;
  // The bundler does not look at types, so a type error would otherwise ship.
  await runOrThrow([
    join(root, "node_modules/typescript/bin/tsc"),
    "--noEmit",
    "-p",
    join(src, "tsconfig.json"),
  ]);

  const tmp = join(out, `.${name}.tmp`);
  await rm(tmp, { recursive: true, force: true });
  await runOrThrow([
    "build",
    "--target=browser",
    "--format=esm",
    `--outdir=${join(tmp, dirname(worker))}`,
    join(src, "src", `${basename(worker, ".js")}.ts`),
  ]);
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
  const built = await access(join(dir, MARKER)).then(() => true, () => false);
  if (built) await rm(dir, { recursive: true, force: true });
}
for (const name of names) await build(name, out);
