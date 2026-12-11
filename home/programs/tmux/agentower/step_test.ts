import { assertEquals } from "@std/assert";
import { test } from "bun:test";
import { isFollower, stepTarget } from "./step.ts";

// Every pane in list-panes -a order; a, c, e are agents.
const ORDER = ["sh1", "a", "sh2", "c", "sh3", "e"];
const AGENTS = new Set(["a", "c", "e"]);

test("stepTarget moves to the next and previous agent", () => {
  assertEquals(stepTarget(ORDER, AGENTS, "a", 1), "c");
  assertEquals(stepTarget(ORDER, AGENTS, "c", -1), "a");
});

test("stepTarget wraps at both ends", () => {
  assertEquals(stepTarget(ORDER, AGENTS, "e", 1), "a");
  assertEquals(stepTarget(ORDER, AGENTS, "a", -1), "e");
});

test("stepTarget from a non-agent pane takes the agent beside its position", () => {
  assertEquals(stepTarget(ORDER, AGENTS, "sh2", 1), "c");
  assertEquals(stepTarget(ORDER, AGENTS, "sh2", -1), "a");
  assertEquals(stepTarget(ORDER, AGENTS, "sh1", -1), "e");
});

test("stepTarget from an unlisted pane starts at either end", () => {
  assertEquals(stepTarget(ORDER, AGENTS, "gone", 1), "a");
  assertEquals(stepTarget(ORDER, AGENTS, "gone", -1), "e");
});

test("stepTarget has nowhere to go with no other agent", () => {
  assertEquals(stepTarget(ORDER, new Set(), "sh1", 1), null);
  assertEquals(stepTarget(ORDER, new Set(["a"]), "a", 1), null);
  assertEquals(stepTarget(ORDER, new Set(["a"]), "sh2", 1), "a");
  assertEquals(stepTarget([], new Set(), "x", -1), null);
});

test("isFollower picks the sidebar and the dashboard, not the popup", () => {
  assertEquals(
    isFollower("/Users/u/.local/share/agentower/agentower --sidebar"),
    true,
  );
  assertEquals(isFollower("bun /x/agentower-main.ts --dashboard"), true);
  assertEquals(isFollower("/Users/u/.local/share/agentower/agentower"), false);
  assertEquals(
    isFollower(
      "/Users/u/.local/share/agentower/agentower --next /dev/ttys0 %1",
    ),
    false,
  );
  assertEquals(isFollower("vim --sidebar-notes"), false);
});
