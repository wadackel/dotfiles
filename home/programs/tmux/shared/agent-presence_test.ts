import { test } from "bun:test";
import { assert, assertEquals } from "@std/assert";
import {
  AGENT_NAMES,
  isEmbedded,
  parsePsLine,
  type PsRow,
} from "./agent-presence.ts";

function makeGetRow(
  chain: Record<number, PsRow>,
): (pid: number) => Promise<PsRow | null> {
  return (pid) => Promise.resolve(chain[pid] ?? null);
}

test("AGENT_NAMES contains every managed agent", () => {
  assert(AGENT_NAMES.has("claude"));
  assert(AGENT_NAMES.has("codex"));
  assert(AGENT_NAMES.has("opencode"));
  assert(AGENT_NAMES.has("agy"));
});

test("isEmbedded: agy started from a Claude pane -> true", async () => {
  const chain: Record<number, PsRow> = {
    100: { ppid: 200, comm: "bun" },
    200: { ppid: 300, comm: "agy" },
    300: { ppid: 400, comm: "zsh" },
    400: { ppid: 500, comm: "claude" },
    500: { ppid: 1, comm: "zsh" },
  };
  assertEquals(await isEmbedded(100, makeGetRow(chain)), true);
});

test("isEmbedded: top-level codex (single agent in ancestry) -> false", async () => {
  // chain: deno_self(100) -> sh(200) -> codex(300) -> zsh(400) -> tmux(1)
  const chain: Record<number, PsRow> = {
    100: { ppid: 200, comm: "deno" },
    200: { ppid: 300, comm: "sh" },
    300: { ppid: 400, comm: "codex" },
    400: { ppid: 1, comm: "zsh" },
  };
  assertEquals(await isEmbedded(100, makeGetRow(chain)), false);
});

test("isEmbedded: Claude -> codex via skill (two agents in ancestry) -> true", async () => {
  // chain: deno(100) -> sh(200) -> codex(300) -> bash(400) -> claude(500) -> zsh(600)
  const chain: Record<number, PsRow> = {
    100: { ppid: 200, comm: "deno" },
    200: { ppid: 300, comm: "sh" },
    300: { ppid: 400, comm: "codex" },
    400: { ppid: 500, comm: "bash" },
    500: { ppid: 600, comm: "claude" },
    600: { ppid: 1, comm: "zsh" },
  };
  assertEquals(await isEmbedded(100, makeGetRow(chain)), true);
});

test("isEmbedded: codex -> codex nested (same agent twice) -> true", async () => {
  // chain: deno(100) -> sh(200) -> codex(300) -> sh(400) -> codex(500) -> zsh(600)
  const chain: Record<number, PsRow> = {
    100: { ppid: 200, comm: "deno" },
    200: { ppid: 300, comm: "sh" },
    300: { ppid: 400, comm: "codex" },
    400: { ppid: 500, comm: "sh" },
    500: { ppid: 600, comm: "codex" },
    600: { ppid: 1, comm: "zsh" },
  };
  assertEquals(await isEmbedded(100, makeGetRow(chain)), true);
});

test("isEmbedded: Claude -> opencode via skill -> true", async () => {
  // chain: bun(100) -> sh(200) -> opencode(300) -> bash(400) -> claude(500) -> zsh(600)
  const chain: Record<number, PsRow> = {
    100: { ppid: 200, comm: "bun" },
    200: { ppid: 300, comm: "sh" },
    300: { ppid: 400, comm: "opencode" },
    400: { ppid: 500, comm: "bash" },
    500: { ppid: 600, comm: "claude" },
    600: { ppid: 1, comm: "zsh" },
  };
  assertEquals(await isEmbedded(100, makeGetRow(chain)), true);
});

test("isEmbedded: walk terminates safely at pid<=1 with no agent in chain -> false", async () => {
  const chain: Record<number, PsRow> = {
    100: { ppid: 0, comm: "deno" },
  };
  assertEquals(await isEmbedded(100, makeGetRow(chain)), false);
});

test("isEmbedded: getRow returning null halts walk -> false", async () => {
  const getRow = (_pid: number) => Promise.resolve(null);
  assertEquals(await isEmbedded(100, getRow), false);
});

test("parsePsLine: basename normalize -> {ppid, comm}", () => {
  assertEquals(parsePsLine("62800 claude"), {
    ppid: 62800,
    comm: "claude",
  });
});

test("parsePsLine: full path + trailing whitespace -> trimmed basename", () => {
  assertEquals(
    parsePsLine("  62800   /etc/profiles/per-user/wadackel/bin/codex  "),
    {
      ppid: 62800,
      comm: "codex",
    },
  );
});

test("parsePsLine: malformed line -> null", () => {
  assertEquals(parsePsLine("not a ps line"), null);
});

test("parsePsLine: a Nix-wrapped agent keeps its own name", () => {
  assertEquals(
    parsePsLine("1 /nix/store/x-opencode-2.5.1/bin/.opencode-wrapped"),
    { ppid: 1, comm: "opencode" },
  );
});

test("isEmbedded: a background claude below its daemon -> false", async () => {
  // chain: bun(100) -> session(200) -> pty host(300) -> daemon(400) -> claude(500)
  const rows: Record<number, string> = {
    100: "200 bun",
    200: "300 claude bg-spare",
    300: "400 claude bg-pty-host",
    400: "500 /nix/store/x-claude-2.1.358/bin/.claude-wrapped",
    500: "1 claude",
  };
  assertEquals(
    await isEmbedded(100, (pid) => Promise.resolve(parsePsLine(rows[pid]))),
    false,
  );
});

test("isEmbedded: claude in an opencode shell whose server is gone -> true", async () => {
  // chain: bun(100) -> claude(200) -> sh(300) -> opencode-pty(400) -> launchd
  const rows: Record<number, string> = {
    100: "200 bun",
    200: "300 claude",
    300: "400 sh",
    400: "1 /Users/u/.cache/opencode/bin/opencode-pty/0.6.0/opencode-pty",
  };
  assertEquals(
    await isEmbedded(100, (pid) => Promise.resolve(parsePsLine(rows[pid]))),
    true,
  );
});
