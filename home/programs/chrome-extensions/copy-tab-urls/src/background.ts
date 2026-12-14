import { type Format, formatLabel, formatTabs } from "./lib/format.ts";
import { onMenuFormatChange, readMenuFormat } from "./lib/settings.ts";

const MENU_ID = "copy-tab-urls";
const commandFormat: Record<string, Format> = {
  "copy-url": "url",
  "copy-markdown": "markdown",
};
const NOTICE_MS = 2000;

const menuTitle = (format: Format) => `Copy tab URLs (${formatLabel[format]})`;

chrome.runtime.onInstalled.addListener(async () => {
  const format = await readMenuFormat();
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: menuTitle(format),
      contexts: ["tab"],
    });
  });
});

onMenuFormatChange((format) => {
  void chrome.contextMenus.update(MENU_ID, { title: menuTitle(format) });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (tab && info.menuItemId === MENU_ID) {
    await copyTabs(tab, await readMenuFormat());
  }
});

chrome.commands.onCommand.addListener((command, tab) => {
  const format = commandFormat[command];
  if (tab && format) void copyTabs(tab, format);
});

// Right-clicking a tab outside the selection acts on that tab alone, the same
// as Chrome's own tab menu items.
async function tabsFor(trigger: chrome.tabs.Tab): Promise<chrome.tabs.Tab[]> {
  if (!trigger.highlighted) return [trigger];
  const tabs = await chrome.tabs.query({
    windowId: trigger.windowId,
    highlighted: true,
  });
  return tabs.sort((a, b) => a.index - b.index);
}

async function copyTabs(
  trigger: chrome.tabs.Tab,
  format: Format,
): Promise<void> {
  const tabs = await tabsFor(trigger);
  const text = formatTabs(
    tabs.map((tab) => ({
      url: tab.url || tab.pendingUrl || "",
      title: tab.title ?? "",
    })),
    format,
  );
  let copied = true;
  try {
    await navigator.clipboard.writeText(text);
  } catch (error) {
    console.error("copy-tab-urls: clipboard write failed", error);
    copied = false;
  }
  const [active] = await chrome.tabs.query({
    windowId: trigger.windowId,
    active: true,
  });
  if (!active?.id) return;
  const message = copied
    ? `Copied ${tabs.length} URL${tabs.length === 1 ? "" : "s"} (${
      formatLabel[format]
    })`
    : "Could not copy the URLs";
  await notify(active.id, message, copied ? String(tabs.length) : "!");
}

// chrome:// pages and the Web Store refuse injected scripts; the toolbar badge
// is the one place left to show the result there.
async function notify(
  tabId: number,
  message: string,
  badge: string,
): Promise<void> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: showToast,
      args: [message, NOTICE_MS],
    });
  } catch {
    await chrome.action.setBadgeText({ tabId, text: badge });
    setTimeout(
      () => void chrome.action.setBadgeText({ tabId, text: "" }),
      NOTICE_MS,
    );
  }
}

// Runs in the page, so it can use nothing from this module's scope.
function showToast(message: string, durationMs: number): void {
  const host = document.createElement("div");
  host.style.cssText =
    "all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483647";
  const root = host.attachShadow({ mode: "closed" });
  const box = document.createElement("div");
  box.textContent = message;
  box.style.cssText = [
    "font:13px/1.4 -apple-system,BlinkMacSystemFont,sans-serif",
    "color:#fff",
    "background:rgba(32,33,36,.92)",
    "padding:8px 12px",
    "border-radius:8px",
    "box-shadow:0 2px 8px rgba(0,0,0,.3)",
  ].join(";");
  root.append(box);
  document.documentElement.append(host);
  setTimeout(() => host.remove(), durationMs);
}
