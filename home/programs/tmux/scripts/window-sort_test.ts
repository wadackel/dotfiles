import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import type { Place } from "./window-name.ts";
import { sortedOrder, type SortWindow, swapSteps } from "./window-sort.ts";

const GH = "/Users/me/develop/github.com";

function repo(owner: string, name: string, worktree?: string): Place {
  const root = `${GH}/${owner}/${name}`;
  return {
    key: worktree ? `${root}-worktrees/${worktree}` : root,
    label: name,
    parent: owner,
    root,
    worktree,
  };
}

function dir(path: string): Place {
  const parts = path.split("/");
  return { key: path, label: parts.at(-1)!, parent: parts.at(-2)! };
}

function order(windows: [string, Place | undefined][]): string[] {
  const list: SortWindow[] = windows.map(([id, place]) => ({ id, place }));
  return sortedOrder(list);
}

function apply(current: string[], target: string[]): string[] {
  const order = [...current];
  for (const [a, b] of swapSteps(current, target)) {
    const i = order.indexOf(a);
    const j = order.indexOf(b);
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

test("repositories by name, main checkout before worktrees in number order", () => {
  const kw = (wt?: string) => repo("acme", "knowledgework", wt);
  const gl = (wt?: string) => repo("acme", "greenline", wt);
  assertEquals(
    order([
      ["kno", kw()],
      ["k2", kw("k2")],
      ["k10", kw("k10")],
      ["k9", kw("k9")],
      ["g3", gl("g3")],
      ["gre", gl()],
      ["kwdp", repo("acme", "kwdp")],
      ["dot", { ...repo("me", "dotfiles"), root: "/Users/me/dotfiles" }],
    ]),
    ["dot", "gre", "g3", "kno", "k2", "k9", "k10", "kwdp"],
  );
});

test("the same name under two owners goes by owner", () => {
  assertEquals(
    order([
      ["w", repo("alice", "storycap-testrun")],
      ["r", repo("reg-viz", "storycap-testrun")],
    ]),
    ["w", "r"],
  );
});

test("names compare without case", () => {
  assertEquals(
    order([["b", repo("me", "beta")], ["A", repo("me", "Alpha")]]),
    ["A", "b"],
  );
});

test("windows on the same place keep their order", () => {
  assertEquals(
    order([
      ["z1", repo("me", "zeta")],
      ["a", repo("me", "alpha")],
      ["z2", repo("me", "zeta")],
    ]),
    ["a", "z1", "z2"],
  );
});

test("windows outside a repository or named by hand go last as they were", () => {
  assertEquals(
    order([
      ["home", dir("/Users/me")],
      ["zeta", repo("me", "zeta")],
      ["logs", undefined],
      ["notes", dir("/Users/me/Documents/Main")],
      ["alpha", repo("me", "alpha")],
    ]),
    ["alpha", "zeta", "home", "logs", "notes"],
  );
});

test("no swaps when already in order", () => {
  assertEquals(swapSteps(["a", "b", "c"], ["a", "b", "c"]), []);
});

test("swaps take any order to the target", () => {
  const target = ["a", "b", "c", "d", "e"];
  for (
    const current of [["e", "d", "c", "b", "a"], ["b", "c", "d", "e", "a"]]
  ) {
    assertEquals(apply(current, target), target);
  }
});
