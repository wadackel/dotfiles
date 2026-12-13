#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null

// Only node: imports on purpose: the flake check (checks.config-lint) runs in a
// sandboxed builder that has no node_modules.

import type { Stats } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";

// Present at the root of this repository; a root without it is a wrong argument.
const ROOT_MARKER = "flake.nix";
const SKIP_DIRS = new Set([
  ".git",
  ".claude",
  ".direnv",
  "result",
  "node_modules",
]);
const LITERAL_EXTENSIONS = new Set([".nix", ".yaml", ".yml", ".json"]);
const ALLOW_MARKER = "config-lint: allow";
// `path:line` entries exempt from home-literal where a line comment cannot be
// written (strict JSON). Empty until a literal has to stay.
const HOME_LITERAL_ALLOW: ReadonlySet<string> = new Set();
// `$`, `*` and `{` are outside the character class, so `/Users/$USER`, `/Users/*` and
// `/Users/${username}` fall through without a lookahead.
const HOME_LITERAL = /\/Users\/[A-Za-z0-9._-]+/;

type Finding = { path: string; line: number; rule: string; message: string };

async function* walk(dir: string): AsyncGenerator<string> {
  const entries = await readdir(dir, { withFileTypes: true });
  // A vendored skill directory carries a `.<vendor>-source` marker; its upstream
  // files are not ours to annotate, so the whole directory is skipped.
  if (entries.some((e) => e.isFile() && /^\..*-source$/.test(e.name))) return;
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      yield* walk(path);
    } else if (entry.isFile()) {
      yield path;
    }
  }
}

function relative(root: string, path: string): string {
  return path.startsWith(root + "/") ? path.slice(root.length + 1) : path;
}

function lintHomeLiteral(
  path: string,
  text: string,
  findings: Finding[],
): void {
  text.split("\n").forEach((line, i) => {
    if (line.includes(ALLOW_MARKER)) return;
    if (!HOME_LITERAL.test(line)) return;
    if (HOME_LITERAL_ALLOW.has(`${path}:${i + 1}`)) return;
    findings.push({
      path,
      line: i + 1,
      rule: "home-literal",
      message:
        "home directory literal; use ~/, $HOME, ${config.home.homeDirectory} or mkHomeDir so both profiles work",
    });
  });
}

export async function lintRepo(root: string): Promise<Finding[]> {
  const findings: Finding[] = [];
  for await (const path of walk(root)) {
    const rel = relative(root, path);
    const base = rel.slice(rel.lastIndexOf("/") + 1);
    const ext = base.slice(base.lastIndexOf("."));
    if (LITERAL_EXTENSIONS.has(ext) && !/(^|\/)fixtures?\//.test(rel)) {
      lintHomeLiteral(rel, await readFile(path, "utf8"), findings);
    }
  }
  return findings.sort((a, b) =>
    a.path === b.path ? a.line - b.line : a.path.localeCompare(b.path)
  );
}

if (import.meta.main) {
  const root = (process.argv[2] ?? ".").replace(/\/+$/, "");
  if (root === "") {
    console.error("config-lint: the repository root cannot be /");
    process.exit(2);
  }
  let info: Stats;
  try {
    info = await stat(root);
    await stat(`${root}/${ROOT_MARKER}`);
  } catch (e) {
    console.error(`config-lint: cannot read ${root}: ${(e as Error).message}`);
    process.exit(2);
  }
  if (!info.isDirectory()) {
    console.error(`config-lint: ${root} is not a directory`);
    process.exit(2);
  }
  const findings = await lintRepo(root);
  for (const f of findings) {
    console.log(`${f.path}:${f.line}:[error] ${f.rule}: ${f.message}`);
  }
  console.log(`${findings.length} errors`);
  process.exit(findings.length > 0 ? 1 : 0);
}
