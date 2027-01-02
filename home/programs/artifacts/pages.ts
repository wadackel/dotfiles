import type { ArtifactMeta } from "./store.ts";

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function inlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

const HEAD =
  `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="color-scheme" content="light dark">`;

export function libraryHtml(token: string): string {
  const config = inlineJson({ page: "library", token });
  return `<!doctype html>
<html lang="ja">
<head>${HEAD}<link rel="stylesheet" href="/__web/host.css"><title>Artifacts</title></head>
<body data-page="library">
<script>window.__ARTIFACT_PAGE__ = ${config};</script>
<div id="library-app" class="library">
  <header class="library-header">
    <div>
      <p class="eyebrow">Local artifact host</p>
      <h1>Artifacts</h1>
    </div>
    <input id="library-filter" class="filter" type="search" placeholder="タイトルで絞り込む" aria-label="タイトルで絞り込む" autocomplete="off">
  </header>
  <p id="library-status" class="status" hidden>再接続中…</p>
  <p id="library-error" class="error" hidden></p>
  <main id="library-list" class="artifact-grid" aria-live="polite">
    <p class="empty">読み込み中…</p>
  </main>
</div>
<script type="module" src="/__web/host.js"></script>
</body>
</html>
`;
}

export function htmlArtifactHtml(token: string, meta: ArtifactMeta): string {
  const config = inlineJson({
    page: "html",
    token,
    artifact: {
      id: meta.id,
      title: meta.title,
      kind: meta.kind,
      version: meta.version,
    },
  });
  return `<!doctype html>
<html lang="ja">
<head>${HEAD}<link rel="stylesheet" href="/__web/host.css"><title>${
    escapeHtml(meta.title)
  }</title></head>
<body data-page="html">
<script>window.__ARTIFACT_PAGE__ = ${config};</script>
<div id="html-shell" class="html-shell">
  <iframe id="artifact-frame" class="artifact-frame" sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox" title="${
    escapeHtml(meta.title)
  }"></iframe>
</div>
<div id="connection-status" class="connection-status" hidden>再接続中…</div>
<script type="module" src="/__web/host.js"></script>
</body>
</html>
`;
}

export function sheetArtifactHtml(token: string, meta: ArtifactMeta): string {
  const config = inlineJson({
    page: "sheet",
    token,
    artifact: {
      id: meta.id,
      title: meta.title,
      kind: meta.kind,
      version: meta.version,
    },
  });
  return `<!doctype html>
<html lang="ja">
<head>${HEAD}<link rel="stylesheet" href="/__web/sheet.css"><title>${
    escapeHtml(meta.title)
  }</title></head>
<body data-page="sheet">
<script id="artifact-page-config" type="application/json">${config}</script>
<div id="root"></div>
<script type="module" src="/__web/sheet.js"></script>
</body>
</html>
`;
}

export function notFoundHtml(): string {
  return `<!doctype html>
<html lang="ja">
<head>${HEAD}<link rel="stylesheet" href="/__web/host.css"><title>Not found</title></head>
<body data-page="not-found">
<div class="library"><div class="empty-state"><h1>404</h1><p>この artifact は見つかりません。</p><a href="/">ライブラリへ戻る</a></div></div>
</body>
</html>
`;
}

export const RUNTIME_SCRIPT = `(() => {
  const pending = new Map();
  const subscribers = new Map();
  let sequence = 0;
  const hasParent = Boolean(window.parent && window.parent !== window);
  const call = (method, args) => {
    if (!hasParent) {
      return Promise.reject(new Error("Artifact data is available only inside the artifact host"));
    }
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      window.parent.postMessage({ __artifact: "call", id, method, args }, "*");
    });
  };
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const message = event.data;
    if (!message || typeof message !== "object") return;
    if (message.__artifact === "response") {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.ok) entry.resolve(message.result);
      else entry.reject(new Error(message.error || "Artifact data request failed"));
      return;
    }
    if (message.__artifact === "change") {
      if (message.clear) {
        for (const set of subscribers.values()) {
          for (const callback of [...set]) {
            try { callback(undefined); } catch (error) { console.error(error); }
          }
        }
        return;
      }
      const set = subscribers.get(message.key);
      if (!set) return;
      const value = message.deleted ? undefined : message.value;
      for (const callback of [...set]) {
        try { callback(value); } catch (error) { console.error(error); }
      }
    }
  });
  const subscribe = (key, callback) => {
    if (typeof key !== "string" || typeof callback !== "function") {
      throw new TypeError("Artifact.data.subscribe(key, callback) expects a key and a function");
    }
    let set = subscribers.get(key);
    if (!set) {
      set = new Set();
      subscribers.set(key, set);
    }
    if (set.size === 0 && hasParent) {
      window.parent.postMessage({ __artifact: "subscribe", key }, "*");
    }
    set.add(callback);
    return () => {
      const current = subscribers.get(key);
      if (!current) return;
      current.delete(callback);
      if (current.size === 0) {
        subscribers.delete(key);
        if (hasParent) window.parent.postMessage({ __artifact: "unsubscribe", key }, "*");
      }
    };
  };
  const Artifact = Object.freeze({
    data: Object.freeze({
      get: (key) => call("data.get", [key]),
      set: (key, value) => call("data.set", [key, value]),
      delete: (key) => call("data.delete", [key]),
      list: () => call("data.list", []),
      subscribe,
    }),
  });
  Object.defineProperty(window, "Artifact", {
    value: Artifact,
    configurable: false,
    enumerable: true,
    writable: false,
  });
})();`;

function findTagEnd(html: string, start: number): number {
  let quote: string | null = null;
  for (let i = start + 1; i < html.length; i++) {
    const ch = html[i]!;
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function skipTemplateContent(html: string, start: number): number {
  let depth = 1;
  let i = start;
  while (i < html.length && depth > 0) {
    const lt = html.indexOf("<", i);
    if (lt === -1) return html.length;
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith("<![CDATA[", lt)) {
      const end = html.indexOf("]]>", lt + 9);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const end = html.indexOf(">", lt + 2);
      i = end === -1 ? html.length : end + 1;
      continue;
    }
    const close = /^<\/template\b/i.test(html.slice(lt));
    const open = /^<template\b/i.test(html.slice(lt));
    const end = findTagEnd(html, lt);
    if (end === -1) return html.length;
    if (close) {
      depth -= 1;
      i = end + 1;
      continue;
    }
    if (open) {
      depth += 1;
      i = end + 1;
      continue;
    }
    const nameMatch = /^<([A-Za-z][A-Za-z0-9:-]*)/.exec(html.slice(lt));
    const name = nameMatch?.[1]?.toLowerCase();
    if (
      name === "script" || name === "style" || name === "textarea" ||
      name === "title" || name === "xmp" || name === "iframe" ||
      name === "noembed" || name === "noframes" || name === "noscript"
    ) {
      const closer = new RegExp(`</${escapeRegExp(name)}\\s*>`, "i");
      const match = closer.exec(html.slice(end + 1));
      i = match ? end + 1 + match.index + match[0].length : html.length;
      continue;
    }
    i = end + 1;
  }
  return i;
}

export function injectRuntime(html: string): string {
  const tag = `<script data-artifact-runtime>${RUNTIME_SCRIPT}</script>`;
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) break;
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith("<![CDATA[", lt)) {
      const end = html.indexOf("]]>", lt + 9);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const end = html.indexOf(">", lt + 2);
      i = end === -1 ? html.length : end + 1;
      continue;
    }
    const nameMatch = /^<([A-Za-z][A-Za-z0-9:-]*)/.exec(html.slice(lt));
    if (!nameMatch) {
      i = lt + 1;
      continue;
    }
    const name = nameMatch[1]!.toLowerCase();
    const end = findTagEnd(html, lt);
    if (end === -1) break;
    if (name === "head") {
      const at = end + 1;
      return html.slice(0, at) + tag + html.slice(at);
    }
    if (name === "template") {
      i = skipTemplateContent(html, end + 1);
      continue;
    }
    if (
      name === "script" || name === "style" || name === "textarea" ||
      name === "title" || name === "noscript" || name === "iframe" ||
      name === "xmp" || name === "noembed" || name === "noframes"
    ) {
      const close = new RegExp(`</${escapeRegExp(name)}\\s*>`, "i");
      const match = close.exec(html.slice(end + 1));
      i = match ? end + 1 + match.index + match[0].length : html.length;
      continue;
    }
    i = end + 1;
  }
  let insertion = 0;
  let pos = 0;
  while (pos < html.length) {
    while (pos < html.length && /\s/.test(html[pos]!)) pos++;
    if (html.startsWith("<!--", pos)) {
      const end = html.indexOf("-->", pos + 4);
      if (end === -1) break;
      pos = end + 3;
      continue;
    }
    if (/^<!doctype\b/i.test(html.slice(pos))) {
      const end = findTagEnd(html, pos);
      if (end === -1) break;
      insertion = end + 1;
      pos = end + 1;
      continue;
    }
    if (/^<html\b/i.test(html.slice(pos))) {
      const end = findTagEnd(html, pos);
      if (end === -1) break;
      insertion = end + 1;
    }
    break;
  }
  return html.slice(0, insertion) + tag + html.slice(insertion);
}
