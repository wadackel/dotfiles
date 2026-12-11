// OSC 8 links for the GitHub references Agentower draws. A bare `#123` on a
// row or in a preview belongs to that pane's repository, which WezTerm cannot
// tell from the sidebar's or the popup's own directory, so Agentower links it
// itself; WezTerm keeps an explicit link over its own hyperlink_rules.

import { OSC8_CLOSE, truncateAnsiLine } from "./ansi.ts";
import { ELLIPSIS, stringCells } from "./cell_width.ts";

// The same match as the bare `#123` rule in wezterm.lua's hyperlink_rules: not
// after a word character, `/` (`owner/repo#1` is WezTerm's), `#` or `&`
// (`&#123;`), and not followed by one.
const ISSUE_REF = /(?<![\w/#&])#(\d+)\b/g;
const ESCAPE =
  /\x1b\[[\x30-\x3F]*[\x20-\x2F]*[\x40-\x7E]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

export function osc8(url: string, text: string): string {
  return `\x1b]8;;${url}\x1b\\${text}${OSC8_CLOSE}`;
}

export function pullUrl(slug: string, number: number): string {
  return `https://github.com/${slug}/pull/${number}`;
}

// `/issues/N` because GitHub redirects it to `/pull/N` when N is a PR.
export function issueUrl(slug: string, number: string | number): string {
  return `https://github.com/${slug}/issues/${number}`;
}

// Links every bare `#123` in `text` to `slug`'s issue, leaving the escape
// sequences already in it (SGR from capture-pane) alone. No slug, no links.
export function linkIssueRefs(text: string, slug: string): string {
  if (!slug || !text.includes("#")) return text;
  const link = (plain: string) =>
    plain.replace(ISSUE_REF, (ref, n: string) => osc8(issueUrl(slug, n), ref));
  let out = "";
  let last = 0;
  for (const m of text.matchAll(ESCAPE)) {
    out += link(text.slice(last, m.index)) + m[0];
    last = m.index + m[0].length;
  }
  return out + link(text.slice(last));
}

// truncateToCells for a line whose `#123` are linked: the refs are found in the
// whole line before it is cut, so a `#12345` cut to `#12…` still opens 12345.
export function truncateLinked(
  text: string,
  cells: number,
  slug: string,
): string {
  if (cells <= 0) return "";
  if (stringCells(text) <= cells) return linkIssueRefs(text, slug);
  return truncateAnsiLine(linkIssueRefs(text, slug), cells - 1) + ELLIPSIS;
}
