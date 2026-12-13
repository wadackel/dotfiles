import { assertEquals, assertRejects } from "@std/assert";
import { test } from "bun:test";
import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply, mergeSettings } from "./apply-settings.ts";

const managed = {
  settings: { toolPermission: "always-proceed" },
  deny: ["command(npm publish)", "command(sudo rm)"],
};

test("managed keys overwrite and agy's own keys stay", () => {
  const current = {
    toolPermission: "request-review",
    trustedWorkspaces: ["/repo"],
    permissions: { allow: ["command(rg)"] },
  };
  assertEquals(mergeSettings(current, managed), {
    toolPermission: "always-proceed",
    trustedWorkspaces: ["/repo"],
    permissions: {
      allow: ["command(rg)"],
      deny: ["command(npm publish)", "command(sudo rm)"],
    },
  });
});

test("deny keeps rules agy added and does not duplicate managed ones", () => {
  const current = {
    permissions: { deny: ["command(sudo rm)", "command(curl)"] },
  };
  assertEquals(mergeSettings(current, managed).permissions, {
    deny: ["command(sudo rm)", "command(curl)", "command(npm publish)"],
  });
});

async function withDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "agy-settings-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("apply creates the file 0600, then is a noop", async () => {
  await withDir(async (dir) => {
    const managedPath = join(dir, "managed.json");
    const target = join(dir, "settings.json");
    await writeFile(managedPath, JSON.stringify(managed));
    assertEquals(await apply(managedPath, target), "created");
    assertEquals((await stat(target)).mode & 0o777, 0o600);
    assertEquals(
      JSON.parse(await readFile(target, "utf8")).toolPermission,
      "always-proceed",
    );
    assertEquals(await apply(managedPath, target), "noop");
  });
});

test("apply creates the directory agy has not made yet", async () => {
  await withDir(async (dir) => {
    const managedPath = join(dir, "managed.json");
    const target = join(dir, "antigravity-cli", "settings.json");
    await writeFile(managedPath, JSON.stringify(managed));
    assertEquals(await apply(managedPath, target), "created");
  });
});

test("apply replaces a leftover tmp instead of writing through it", async () => {
  await withDir(async (dir) => {
    const managedPath = join(dir, "managed.json");
    const target = join(dir, "settings.json");
    const victim = join(dir, "victim");
    await writeFile(managedPath, JSON.stringify(managed));
    await writeFile(target, "{}");
    await writeFile(victim, "keep");
    await symlink(victim, `${target}.nix-tmp`);
    await apply(managedPath, target);
    assertEquals(await readFile(victim, "utf8"), "keep");
    assertEquals((await stat(target)).mode & 0o777, 0o600);

    await writeFile(`${target}.nix-tmp`, "");
    await chmod(`${target}.nix-tmp`, 0o644);
    await writeFile(managedPath, JSON.stringify({ ...managed, deny: ["x"] }));
    await apply(managedPath, target);
    assertEquals((await stat(target)).mode & 0o777, 0o600);
  });
});

test("apply refuses an unparsable settings.json and leaves it", async () => {
  await withDir(async (dir) => {
    const managedPath = join(dir, "managed.json");
    const target = join(dir, "settings.json");
    await writeFile(managedPath, JSON.stringify(managed));
    await writeFile(target, "{ broken");
    await assertRejects(() => apply(managedPath, target));
    assertEquals(await readFile(target, "utf8"), "{ broken");
  });
});
