export type Format = "url" | "markdown";

export type TabLink = { url: string; title: string };

export const formats: Format[] = ["url", "markdown"];

export const formatLabel: Record<Format, string> = {
  url: "URLs only",
  markdown: "Markdown list",
};

// Used by the context menu until a format is picked on the options page.
export const DEFAULT_FORMAT: Format = "url";

export const isFormat = (value: unknown): value is Format =>
  formats.includes(value as Format);

// Brackets and a backslash in a page title would end or escape the link text.
const escapeLinkText = (text: string): string =>
  text.replace(/[\\[\]]/g, "\\$&");

// Tab URLs arrive percent-encoded except for these, and an unbalanced
// parenthesis ends the link destination early.
const escapeLinkUrl = (url: string): string =>
  url.replaceAll("(", "%28").replaceAll(")", "%29").replaceAll(" ", "%20");

export function formatTabs(tabs: TabLink[], format: Format): string {
  if (format === "url") return tabs.map((tab) => tab.url).join("\n");
  return tabs
    .map((tab) =>
      `- [${escapeLinkText(tab.title || tab.url)}](${escapeLinkUrl(tab.url)})`
    )
    .join("\n");
}
