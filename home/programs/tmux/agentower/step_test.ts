import { assertEquals } from "@std/assert";
import { test } from "bun:test";
import { stepTarget } from "./step.ts";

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
