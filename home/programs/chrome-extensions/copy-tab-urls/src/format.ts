export type Format = "url" | "markdown";

export type TabLink = { url: string; title: string };

export const formatLabel: Record<Format, string> = {
  url: "URL だけ",
  markdown: "Markdown リスト",
};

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
