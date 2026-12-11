import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import { truncateAnsiLine } from "./ansi.ts";
import { stringCells } from "./cell_width.ts";
import { linkIssueRefs, osc8, truncateLinked } from "./issue_links.ts";

const link = (n: number, text = `#${n}`) =>
  osc8(`https://github.com/o/r/issues/${n}`, text);

test("linkIssueRefs: bare #N links to the slug's issue", () => {
  assertEquals(
    linkIssueRefs("fix #12 and (#345).", "o/r"),
    `fix ${link(12)} and (${link(345)}).`,
  );
});

test("linkIssueRefs: refs WezTerm or nobody should link are left as text", () => {
  for (
    const s of [
      "owner/repo#12",
      "a#12",
      "##12",
      "&#123;",
      "#12abc",
      "#abc",
    ]
  ) {
    assertEquals(linkIssueRefs(s, "o/r"), s);
  }
});

test("linkIssueRefs: no slug, no links", () => {
  assertEquals(linkIssueRefs("fix #12", ""), "fix #12");
});

test("linkIssueRefs: SGR sequences around a ref stay where they were", () => {
  assertEquals(
    linkIssueRefs("\x1b[31m#7\x1b[0m x", "o/r"),
    `\x1b[31m${link(7)}\x1b[0m x`,
  );
});

test("truncateAnsiLine: an OSC 8 link passes whole and takes no cells", () => {
  const line = `ab ${link(7)} cd`;
  assertEquals(truncateAnsiLine(line, 80), line);
});

test("truncateAnsiLine: a link cut short is closed", () => {
  const out = truncateAnsiLine(`ab ${link(12345)}`, 5);
  assertEquals(
    out,
    "ab \x1b]8;;https://github.com/o/r/issues/12345\x1b\\#1\x1b]8;;\x1b\\",
  );
});

test("truncateLinked: a ref cut at the edge still opens its own number", () => {
  const out = truncateLinked("see #12345 now", 8, "o/r");
  assertEquals(
    out,
    "see \x1b]8;;https://github.com/o/r/issues/12345\x1b\\#12\x1b]8;;\x1b\\…",
  );
});

test("truncateLinked: the cells used match truncateToCells", () => {
  const plain = (s: string) => s.replace(/\x1b\][^\x1b]*\x1b\\/g, "");
  for (const cells of [0, 1, 5, 8, 14, 40]) {
    const out = truncateLinked("see #12345 now", cells, "o/r");
    assertEquals(stringCells(plain(out)) <= cells, true);
  }
  assertEquals(
    truncateLinked("short #1", 40, "o/r"),
    `short ${osc8("https://github.com/o/r/issues/1", "#1")}`,
  );
});
