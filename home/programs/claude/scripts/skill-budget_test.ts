import { test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { assert } from "@std/assert";

// The 2026-09-16 rebuild of /plan and /impl grew about 2.5x in eight weeks, one
// prose fix per observed failure. A budget makes each growth a decision: raise it
// here, in the same commit, with the failure (session id) the addition answers.
const BUDGETS: Record<string, number> = {
  // 2900 → 3150 when /do became shared: agents without the named reviewers get
  // only the prompt, so rules that lived in Claude's agent definitions moved in.
  "home/programs/agents/skills/do": 3150,
  // The version this replaced had a budget of 7,500 words with its two agents, plus a
  // ledger script. A line is added only for a failure seen in a run.
  "home/programs/agents/skills/autopilot": 950,
};

const root = join(import.meta.dirname, "../../../..");

const markdownFiles = (target: string): string[] => {
  if (statSync(target).isFile()) return [target];
  return readdirSync(target, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".md"))
    .map((path) => join(target, path));
};

for (const [target, budget] of Object.entries(BUDGETS)) {
  test(`${target} stays within ${budget} words`, () => {
    const words = markdownFiles(join(root, target))
      .map((file) =>
        readFileSync(file, "utf8").split(/\s+/).filter(Boolean).length
      )
      .reduce((sum, n) => sum + n, 0);
    assert(
      words <= budget,
      `${target} has ${words} words, over its budget of ${budget}`,
    );
  });
}
