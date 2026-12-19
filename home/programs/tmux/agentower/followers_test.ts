import { assertEquals } from "@std/assert";
import { test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { nudgeFollowers, steppedPaneFor } from "./followers.ts";

async function withHome(fn: (base: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(`${tmpdir()}/agentower-followers-`);
  const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    await fn(`${home}/.cache/agentower`);
  } finally {
    process.env.HOME = saved;
    await rm(home, { recursive: true, force: true });
  }
}

test("a step hands its pane to the sidebar of the client it moved", async () => {
  await withHome(async () => {
    // No sidebar registered: nothing is written.
    await nudgeFollowers("/dev/ttys001", "%5");
    assertEquals(steppedPaneFor("/dev/ttys001"), null);
  });
  await withHome(async (base) => {
    await mkdir(`${base}/followers`, { recursive: true });
    // A pid no process has: the step drops its file.
    await writeFile(`${base}/followers/99999999`, "");
    await nudgeFollowers("/dev/ttys001", "%5");
    assertEquals(steppedPaneFor("/dev/ttys001"), "%5");
    assertEquals(steppedPaneFor("/dev/ttys002"), null);
    assertEquals(await readdir(`${base}/followers`), []);
  });
});
