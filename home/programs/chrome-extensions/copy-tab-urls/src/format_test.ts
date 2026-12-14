import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import { formatTabs } from "./format.ts";

const tabs = [
  { url: "https://a.example/", title: "A" },
  { url: "https://b.example/x?q=1", title: "B" },
];

test("url: one URL per line, in the given order", () => {
  assertEquals(
    formatTabs(tabs, "url"),
    "https://a.example/\nhttps://b.example/x?q=1",
  );
});

test("markdown: one list item per tab", () => {
  assertEquals(
    formatTabs(tabs, "markdown"),
    "- [A](https://a.example/)\n- [B](https://b.example/x?q=1)",
  );
});

test("markdown: brackets in the title and parentheses in the URL keep the link intact", () => {
  assertEquals(
    formatTabs(
      [{ url: "https://w.example/Foo_(bar)", title: "[draft] a\\b" }],
      "markdown",
    ),
    "- [\\[draft\\] a\\\\b](https://w.example/Foo_%28bar%29)",
  );
});

test("markdown: an untitled tab uses its URL as the text", () => {
  assertEquals(
    formatTabs([{ url: "https://a.example/", title: "" }], "markdown"),
    "- [https://a.example/](https://a.example/)",
  );
});
