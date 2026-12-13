#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null
// Reports the facts a closing check used to find after the PR, from a unit's do file and worktree:
// done-state outputs older than the last edit, routes still not opened, Hits the diff does not
// touch, and a PR body silent about routes not reached. It reports; the unit decides.
// Usage: check-unit.ts --do <do file> [--start <sha>] [--repo <dir>] [--scratch <dir>] [--pr-body <file>]
// Exit 0 with nothing to report, 1 with findings, 2 on bad input.

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { run } from "../../../../agents/lib/proc.ts";

export type DoFile = { start?: string; routes: string[]; real: string[]; hits: string[] };

export function parseDoFile(text: string): DoFile {
  const out: DoFile = { routes: [], real: [], hits: [] };
  let section = "";
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const h = line.match(/^#{1,6}\s+(.*)$/);
    if (h) {
      section = h[1].toLowerCase();
      continue;
    }
    const start = line.match(/^-?\s*Start:\s*`?([0-9a-f]{7,40})/);
    if (start && !out.start) out.start = start[1];
    if (/^-\s.*\broute:/.test(line)) out.routes.push(line);
    if (/^-\s.*\breal:/.test(line)) out.real.push(line);
    if (section.startsWith("hits") && /^-\s/.test(line)) out.hits.push(line);
  }
  return out;
}

const PATH = /(?:^|[\s`'"(=])((?:\/|~\/)[^\s`'",;)]+)/g;
export function absolutePaths(line: string): string[] {
  return [...line.matchAll(PATH)].map((m) => m[1].replace(/^~\//, `${process.env.HOME}/`).replace(/[.:]+$/, ""));
}

// Saved outputs a real: line cites: absolute paths, and relative ones after its arrow, which units
// write against their Scratch directory.
export function outputFiles(line: string, bases: string[]): string[] {
  const rel = (line.split("→").slice(1).join("→").match(/(?:^|[\s`'"(])((?:[\w.-]+\/)*[\w.-]+\.[A-Za-z0-9]{2,5})(?=[\s`'",;:)]|$)/g) ?? [])
    .map((t) => t.replace(/^[\s`'"(]/, ""))
    .filter((t) => !t.startsWith("/") && !/^\d/.test(t));
  const found = absolutePaths(line).filter((p) => existsSync(p) && statSync(p).isFile());
  for (const r of rel) for (const b of bases) {
    const p = join(b, r);
    if (existsSync(p) && statSync(p).isFile()) { found.push(p); break; }
  }
  return [...new Set(found)];
}

const REL = /`([^`\s]+\/[^`\s]*|[^`\s/]+\.[A-Za-z0-9]{1,6})(?::[\d-]+)?`|(?:^|\s)((?:[\w.-]+\/)+[\w.-]+\.[A-Za-z0-9]{1,6})(?::[\d-]+)?/g;
export function repoPaths(line: string): string[] {
  return [...line.matchAll(REL)].map((m) => (m[1] ?? m[2]).replace(/:[\d-]+$/, "")).filter((p) => !isAbsolute(p) && !p.startsWith("~"));
}

async function git(repo: string, args: string[]): Promise<string> {
  const r = await run("git", args, { cwd: repo });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.trim()}`);
  return r.stdout;
}

export async function check(opts: { doFile: string; repo: string; start?: string; prBody?: string; scratch?: string }): Promise<string[]> {
  const d = parseDoFile(readFileSync(opts.doFile, "utf8"));
  const start = opts.start ?? d.start;
  if (!start) throw new Error("no Start sha: pass --start or write `Start:` in the do file");
  const changed = new Set([
    ...(await git(opts.repo, ["diff", "--name-only", start])).split("\n"),
    ...(await git(opts.repo, ["ls-files", "--others", "--exclude-standard"])).split("\n"),
  ].filter(Boolean));
  let lastEdit = 0, lastFile = "";
  // A test, a document or a changeset edited after a run does not change what the run showed.
  for (const f of changed) {
    if (/(^|\/)(__tests__|tests?|spec)\/|\.(test|spec)\.|\.md$|^\.changeset\//.test(f)) continue;
    const p = join(opts.repo, f);
    if (existsSync(p) && statSync(p).mtimeMs > lastEdit) [lastEdit, lastFile] = [statSync(p).mtimeMs, f];
  }
  const findings: string[] = [];
  let undated = 0;
  for (const line of d.real) {
    const files = outputFiles(line, [opts.scratch, dirname(opts.repo), opts.repo].filter((b): b is string => !!b));
    if (!files.length) {
      undated++;
      continue;
    }
    // A baseline from Start and the script that drove a route are older by design.
    for (const f of files.filter((x) => !/before|baseline|base-|start|\.(sh|ts|js|py|mjs)$/i.test(x.split("/").pop()!))) if (lastEdit && statSync(f).mtimeMs < lastEdit) findings.push(`STALE: ${f} is older than the last edit (${lastFile}) — ${line.slice(0, 160)}`);
  }
  for (const line of d.routes) if (/route:\s*not opened/.test(line)) findings.push(`NOT OPENED: ${line.slice(0, 200)}`);
  for (const line of d.hits) {
    const paths = repoPaths(line).filter((p) => existsSync(join(opts.repo, p)) || changed.has(p));
    if (paths.length && !paths.some((p) => changed.has(p) || [...changed].some((c) => c.startsWith(`${p.replace(/\/$/, "")}/`))))
      findings.push(`HIT NOT IN DIFF: ${paths.join(", ")} — is its reason to stay written on the line? ${line.slice(0, 160)}`);
  }
  if (opts.prBody) {
    const body = readFileSync(opts.prBody, "utf8");
    const notReached = d.routes.filter((l) => /route:\s*not reached/.test(l));
    if (notReached.length && !/not (run|reached|verified)|unverified|未確認|確認していない|走らせていない/i.test(body))
      findings.push(`PR BODY: ${notReached.length} route(s) not reached, and the body names nothing that was not run`);
  }
  if (undated) findings.push(`INFO: ${undated} real: line(s) cite no saved file, so their age is not checked`);
  return findings;
}

if (import.meta.main) {
  const { values: a } = parseArgs({
    options: { do: { type: "string" }, start: { type: "string" }, repo: { type: "string", default: process.cwd() }, "pr-body": { type: "string" }, scratch: { type: "string" }, help: { type: "boolean", default: false } },
  });
  if (a.help || !a.do) {
    console.log("Usage: check-unit.ts --do <do file> [--start <sha>] [--repo <dir>] [--scratch <dir>] [--pr-body <file>]");
    process.exit(a.help ? 0 : 2);
  }
  try {
    const f = await check({ doFile: a.do, repo: a.repo!, start: a.start, prBody: a["pr-body"], scratch: a.scratch });
    const real = f.filter((x) => !x.startsWith("INFO:"));
    console.log(f.length ? f.join("\n") : "Nothing to report");
    process.exit(real.length ? 1 : 0);
  } catch (e) {
    console.log(`Error: ${(e as Error).message}`);
    process.exit(2);
  }
}
