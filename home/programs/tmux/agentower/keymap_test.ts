import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import {
  hintKeys,
  type HintState,
  isKeyBurst,
  type KeyAction,
  keyActionFor,
  type KeyBinding,
  type KeyFlag,
  KEYMAP,
  NO_MODIFIERS,
} from "./keymap.ts";

const bindings = Object.entries(KEYMAP) as [KeyAction, KeyBinding][];

test("KEYMAP: no character or flag triggers two actions", () => {
  const owners = new Map<string, KeyAction[]>();
  for (const [action, b] of bindings) {
    for (const t of [...b.chars, ...b.flags.map((f) => `flag:${f}`)]) {
      owners.set(t, [...(owners.get(t) ?? []), action]);
    }
  }
  const shared = [...owners].filter(([, actions]) => actions.length > 1);
  assertEquals(shared, []);
});

test("KEYMAP: every hinted key has a character for its chip", () => {
  const missing = bindings
    .filter(([, b]) => b.hint !== null && b.chars.length === 0)
    .map(([action]) => action);
  assertEquals(missing, []);
});

test("keyActionFor: a flag wins over the text Ink attached to it", () => {
  const flagged = (flag: KeyFlag) => ({ ...NO_MODIFIERS, [flag]: true });
  assertEquals(keyActionFor("", flagged("leftArrow")), "labelPrev");
  assertEquals(keyActionFor("q", flagged("escape")), "escape");
  assertEquals(keyActionFor("\n", NO_MODIFIERS), "jump");
  assertEquals(keyActionFor("z", NO_MODIFIERS), null);
});

test("keyActionFor: x and X act only without Ctrl or Alt", () => {
  assertEquals(keyActionFor("x", NO_MODIFIERS), "stop");
  assertEquals(keyActionFor("X", NO_MODIFIERS), "close");
  for (const held of ["ctrl", "meta"]) {
    for (const input of ["x", "X"]) {
      assertEquals(
        keyActionFor(input, { ...NO_MODIFIERS, [held]: true }),
        null,
        `${held} ${input}`,
      );
    }
  }
});

test("KEYMAP: the free windows take only the keys that need no agent state", () => {
  const free = bindings.filter(([, b]) => b.on.free).map(([a]) => a);
  assertEquals(free, [
    "quit",
    "escape",
    "jump",
    "up",
    "down",
    "screen",
    "preview",
    "close",
  ]);
});

test("isKeyBurst: splits exactly the keys marked burst", () => {
  for (const [action, b] of bindings) {
    for (const c of b.chars) {
      assertEquals(
        isKeyBurst(c + c),
        b.burst,
        `${action} ${JSON.stringify(c)}`,
      );
    }
  }
});

test("hintKeys: the hint bar's keys follow the table on each screen", () => {
  const keys = (state: Partial<HintState>) =>
    hintKeys({
      filterEnabled: false,
      autoRemaining: null,
      screen: "agents",
      empty: false,
      ...state,
    }).map(([key, label]) => `${key} ${label.full}`);
  assertEquals(keys({}), [
    "n next wait",
    "w filter",
    "f free",
    "m label",
    "p preview",
    "a auto",
    "x stop",
    "X close",
  ]);
  assertEquals(keys({ autoRemaining: 3 }).slice(-2), ["a stop", "X close"]);
  assertEquals(keys({ screen: "free" }), [
    "f agents",
    "p preview",
    "X close",
  ]);
  assertEquals(keys({ empty: true, filterEnabled: true }), [
    "w clear",
    "f free",
  ]);
});
