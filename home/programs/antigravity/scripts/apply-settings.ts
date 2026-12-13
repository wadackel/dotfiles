#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null

// Merges the Nix-managed keys into ~/.gemini/antigravity-cli/settings.json.
// A home-manager symlink cannot hold this file: agy rewrites it on every start
// (replacing a symlink with a 0600 regular file) and whenever /config, /model
// or an "always allow" prompt saves a value, so only the managed keys are set
// here and the rest (trustedWorkspaces, permissions.allow, ...) stays agy's.

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

type Json = Record<string, unknown>;

export interface Managed {
  settings: Json;
  deny: string[];
}

export type ApplyAction = "created" | "updated" | "noop";

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseManaged(raw: string): Managed {
  const value = JSON.parse(raw);
  if (
    !isObject(value) || !isObject(value.settings) ||
    !Array.isArray(value.deny) ||
    !value.deny.every((rule: unknown) => typeof rule === "string")
  ) {
    throw new Error('managed settings: expected {"settings": {}, "deny": []}');
  }
  return { settings: value.settings, deny: value.deny };
}

// permissions.deny is a union rather than an overwrite, so a rule added from an
// "always deny" prompt survives the next switch; a rule dropped from Nix stays
// until removed by hand.
export function mergeSettings(current: Json, managed: Managed): Json {
  const next: Json = { ...current, ...managed.settings };
  const permissions = current.permissions ?? {};
  if (!isObject(permissions)) {
    throw new Error("settings.json: permissions is not an object");
  }
  const existing = permissions.deny ?? [];
  if (!Array.isArray(existing)) {
    throw new Error("settings.json: permissions.deny is not an array");
  }
  const deny = [...existing];
  for (const rule of managed.deny) if (!deny.includes(rule)) deny.push(rule);
  next.permissions = { ...permissions, deny };
  return next;
}

async function readIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export async function apply(
  managedPath: string,
  targetPath: string,
): Promise<ApplyAction> {
  const managed = parseManaged(await readFile(managedPath, "utf8"));
  const raw = await readIfExists(targetPath);
  // An unparsable file is left alone: agy shows its own Settings Error screen
  // for it, and overwriting would lose whatever the user was editing.
  const current = raw === null ? {} : JSON.parse(raw);
  if (!isObject(current)) {
    throw new Error(`${targetPath}: expected a JSON object`);
  }

  const next = mergeSettings(current, managed);
  if (raw !== null && JSON.stringify(next) === JSON.stringify(current)) {
    return "noop";
  }
  // agy writes the file 0600 in one step; a rename keeps a half-written file
  // from ever being read by a starting agy.
  // A leftover tmp from a failed run would keep its mode through writeFile.
  const tmp = `${targetPath}.nix-tmp`;
  await mkdir(dirname(targetPath), { recursive: true });
  await rm(tmp, { force: true });
  await writeFile(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  await rename(tmp, targetPath);
  return raw === null ? "created" : "updated";
}

if (import.meta.main) {
  const [managedPath, targetPath] = process.argv.slice(2);
  if (!managedPath || !targetPath) {
    console.error("usage: apply-settings.ts <managed.json> <settings.json>");
    process.exit(2);
  }
  const action = await apply(managedPath, targetPath);
  if (action !== "noop") console.log(`agy settings ${action}: ${targetPath}`);
}
