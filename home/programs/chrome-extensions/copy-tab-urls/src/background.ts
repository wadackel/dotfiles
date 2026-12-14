import { type Format, formatLabel, formatTabs } from "./format.ts";

const MENU_ROOT = "copy-tab-urls";
const formats: Format[] = ["url", "markdown"];
const commandFormat: Record<string, Format> = {
  "copy-url": "url",
  "copy-markdown": "markdown",
};
const NOTICE_MS = 2000;

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ROOT,
      title: "タブの URL をコピー",
      contexts: ["tab"],
    });
    for (const format of formats) {
      chrome.contextMenus.create({
        id: `${MENU_ROOT}:${format}`,
        parentId: MENU_ROOT,
        title: formatLabel[format],
        contexts: ["tab"],
      });
    }
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const format = String(info.menuItemId).split(":")[1] as Format | undefined;
  if (tab && format && formats.includes(format)) void copyTabs(tab, format);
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
    ? `${tabs.length} 件の URL をコピーしました（${formatLabel[format]}）`
    : "URL をコピーできませんでした";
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
