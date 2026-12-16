import { test } from "bun:test";
import { assert, assertEquals } from "@std/assert";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../agents/lib/proc.ts";
import { readAgentUsage } from "../../tmux/shared/agent-usage.ts";
import { parseAgyUsage } from "./agy-usage.ts";

const SCRIPT = join(import.meta.dirname, "agy-usage.ts");
const NOW = 1_797_382_309;

// Trimmed from `agy -p "/usage" --output-format json` on agy 1.5.21, with the
// Claude group never used on this account.
const OUTPUT = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  num_turns: 0,
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              window: "weekly",
              remaining_fraction: 0.8774413466453552,
              reset_time: "2026-12-20T06:25:58Z",
            },
            {
              id: "gemini-5h",
              window: "5h",
              remaining_fraction: 0.9654523134231567,
              reset_time: "2026-12-16T05:46:01Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
            {
              id: "3p-5h",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
});

test("each quota group becomes its own agent, 5h before 7d, as used %", () => {
  assertEquals(parseAgyUsage(OUTPUT, NOW), [
    {
      agent: "agy-gemini",
      updatedAt: NOW,
      windows: [
        {
          label: "5h",
          usedPct: 3,
          resetsAt: Date.parse("2026-12-16T05:46:01Z") / 1000,
        },
        {
          label: "7d",
          usedPct: 12,
          resetsAt: Date.parse("2026-12-20T06:25:58Z") / 1000,
        },
      ],
    },
    {
      agent: "agy-claude",
      updatedAt: NOW,
      windows: [
        { label: "5h", usedPct: 0, resetsAt: 0 },
        { label: "7d", usedPct: 0, resetsAt: 0 },
      ],
    },
  ]);
});

test("a bucket without a remaining figure or reset time is left out", () => {
  const out = JSON.stringify({
    status: "SUCCESS",
    command: {
      data: {
        groups: [{
          buckets: [
            {
              id: "gemini-5h",
              window: "5h",
              reset_time: "2026-12-16T05:46:01Z",
            },
            { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.5 },
            {
              id: "other-5h",
              window: "5h",
              remaining_fraction: 0.5,
              reset_time: "2026-12-16T05:46:01Z",
            },
          ],
        }],
      },
    },
  });
  assertEquals(parseAgyUsage(out, NOW), []);
});

test("a failed or unparsable command yields nothing", () => {
  assertEquals(parseAgyUsage("not json", NOW), []);
  assertEquals(
    parseAgyUsage(JSON.stringify({ status: "ERROR", command: {} }), NOW),
    [],
  );
});

async function withFakeAgy(
  fn: (home: string, calls: string) => Promise<void>,
): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "agy-usage-"));
  const bin = join(home, "bin");
  const calls = join(home, "calls");
  await run("mkdir", ["-p", bin]);
  await writeFile(join(home, "out.json"), OUTPUT);
  // Records the tmux variables it was started with, one line per call.
  await writeFile(
    join(bin, "agy"),
    `#!/bin/sh\necho "pane=\${TMUX_PANE:-} tmux=\${TMUX:-} args=$*" >> "${calls}"\ncat "${home}/out.json"\n`,
  );
  await chmod(join(bin, "agy"), 0o755);
  try {
    await fn(home, calls);
  } finally {
    await rm(home, { recursive: true });
  }
}

function scriptEnv(home: string): Record<string, string> {
  return {
    HOME: home,
    PATH: `${join(home, "bin")}:${process.env.PATH}`,
    TMUX: "/tmp/tmux-501/default,1,0",
    TMUX_PANE: "%3",
  };
}

test("writes a file per group that readAgentUsage accepts, without the pane", async () => {
  await withFakeAgy(async (home, calls) => {
    const { code } = await run(SCRIPT, [], { env: scriptEnv(home) });
    assertEquals(code, 0);
    const gemini = await readAgentUsage(home, "agy-gemini");
    assert(gemini !== null, "agy-gemini.json was not accepted");
    assertEquals(gemini.windows.map((w) => w.label), ["5h", "7d"]);
    assert(await readAgentUsage(home, "agy-claude") !== null);
    assertEquals(
      (await readFile(calls, "utf8")).trim(),
      "pane= tmux= args=-p /usage --output-format json",
    );
  });
});

test("a second run inside a minute does not ask agy again", async () => {
  await withFakeAgy(async (home, calls) => {
    await run(SCRIPT, [], { env: scriptEnv(home) });
    await run(SCRIPT, [], { env: scriptEnv(home) });
    const lines = (await readFile(calls, "utf8")).trim().split("\n");
    assertEquals(lines.length, 1);
  });
});
