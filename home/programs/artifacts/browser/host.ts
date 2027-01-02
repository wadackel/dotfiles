import "./host.css";
import {
  api,
  apiJson,
  createEl,
  formatDate,
  type HostEvent,
  type PageArtifact,
  pageConfig,
  responseError,
  setStatus,
  subscribeEvents,
} from "./common.ts";

interface ArtifactSummary {
  id: string;
  title: string;
  kind: "html" | "sheet";
  createdAt: number;
  updatedAt: number;
  version: number;
  url: string;
}

function initLibrary(token: string): void {
  const list = document.getElementById("library-list")!;
  const filter = document.getElementById("library-filter") as
    | HTMLInputElement
    | null;
  const status = document.getElementById("library-status");
  const errorEl = document.getElementById("library-error");
  let items: ArtifactSummary[] = [];
  let loadSeq = 0;

  const showError = (message: string) => {
    if (!errorEl) return;
    errorEl.textContent = message;
    errorEl.hidden = !message;
  };

  const render = () => {
    const query = (filter?.value ?? "").trim().toLowerCase();
    const visible = query
      ? items.filter((item) => item.title.toLowerCase().includes(query))
      : items;
    list.replaceChildren();
    if (visible.length === 0) {
      const message = items.length === 0
        ? "まだ artifact がありません。エージェントに作ってもらうとここに並びます。"
        : "一致する artifact がありません。";
      list.append(createEl("p", "empty", message));
      return;
    }
    for (const item of visible) {
      const card = createEl("article", "artifact-card");
      const link = createEl("a", "card-main") as HTMLAnchorElement;
      link.href = `/a/${encodeURIComponent(item.id)}/`;
      link.append(createEl("h2", "card-title", item.title));
      const meta = createEl("div", "card-meta");
      meta.append(
        createEl(
          "span",
          `kind-badge kind-${item.kind}`,
          item.kind === "sheet" ? "シート" : "HTML",
        ),
      );
      meta.append(createEl("span", "card-time", formatDate(item.updatedAt)));
      link.append(meta);
      card.append(link);
      const del = createEl(
        "button",
        "delete-button",
        "削除",
      ) as HTMLButtonElement;
      del.type = "button";
      del.setAttribute("aria-label", `${item.title} を削除`);
      del.addEventListener("click", async (event) => {
        event.stopPropagation();
        if (
          !window.confirm(`「${item.title}」と保存されたデータを削除しますか？`)
        ) return;
        del.disabled = true;
        try {
          const res = await api(
            token,
            `/api/artifacts/${encodeURIComponent(item.id)}`,
            { method: "DELETE" },
          );
          if (!res.ok && res.status !== 404) {
            throw new Error(`削除に失敗しました (${res.status})`);
          }
          items = items.filter((entry) => entry.id !== item.id);
          render();
        } catch (error) {
          del.disabled = false;
          showError((error as Error).message);
        }
      });
      card.append(del);
      list.append(card);
    }
  };

  const load = async () => {
    const seq = ++loadSeq;
    try {
      const data = await apiJson<ArtifactSummary[]>(token, "/api/artifacts");
      if (seq !== loadSeq) return;
      items = data;
      showError("");
      render();
    } catch (error) {
      if (seq !== loadSeq) return;
      showError((error as Error).message);
      if (items.length === 0) {
        list.replaceChildren(createEl("p", "empty", "読み込めませんでした。"));
      }
    }
  };

  filter?.addEventListener("input", render);
  let reloadTimer: number | undefined;
  const reloadSoon = () => {
    window.clearTimeout(reloadTimer);
    reloadTimer = window.setTimeout(() => void load(), 80);
  };
  let hadDisconnect = false;
  subscribeEvents(
    token,
    (event: HostEvent) => {
      if (
        event.type.startsWith("artifact.") || event.type === "sheet" ||
        event.type === "data"
      ) reloadSoon();
    },
    (connected) => {
      setStatus(status, connected);
      if (!connected) {
        hadDisconnect = true;
      } else if (hadDisconnect) {
        hadDisconnect = false;
        void load();
      }
    },
  );
  void load();
}

function initHtmlPage(token: string, artifact: PageArtifact): void {
  const iframe = document.getElementById("artifact-frame") as
    | HTMLIFrameElement
    | null;
  const status = document.getElementById("connection-status");
  if (!iframe) return;
  const clientId = globalThis.crypto?.randomUUID?.() ??
    `client-${Math.random().toString(36).slice(2)}`;
  let loadedVersion = artifact.version;
  let hadDisconnect = false;
  const subscribedKeys = new Set<string>();

  const loadVersion = (version: number) => {
    loadedVersion = version;
    subscribedKeys.clear();
    iframe.src = `/a/${
      encodeURIComponent(artifact.id)
    }/raw/index.html?v=${version}`;
  };

  const syncVersion = async () => {
    try {
      const meta = await apiJson<ArtifactSummary>(
        token,
        `/api/artifacts/${encodeURIComponent(artifact.id)}`,
      );
      document.title = meta.title;
      iframe.title = meta.title;
      if (meta.version !== loadedVersion) loadVersion(meta.version);
    } catch {
      // The connection status already reports transport failures.
    }
  };

  const resyncData = async () => {
    if (subscribedKeys.size === 0) return;
    try {
      const res = await api(
        token,
        `/api/artifacts/${encodeURIComponent(artifact.id)}/data`,
      );
      if (!res.ok) return;
      const data = (await res.json()) as Record<string, unknown>;
      for (const key of subscribedKeys) {
        const present = Object.hasOwn(data, key);
        iframe.contentWindow?.postMessage({
          __artifact: "change",
          key,
          value: present ? data[key] : undefined,
          deleted: !present,
        }, "*");
      }
    } catch {
      // Reconnection retries later.
    }
  };

  const reply = (id: number, ok: boolean, result?: unknown, error?: string) => {
    iframe.contentWindow?.postMessage({
      __artifact: "response",
      id,
      ok,
      result,
      error,
    }, "*");
  };

  window.addEventListener("message", (event) => {
    if (event.source !== iframe.contentWindow) return;
    const message = event.data;
    if (!message || typeof message !== "object") return;
    if (message.__artifact === "subscribe" && typeof message.key === "string") {
      subscribedKeys.add(message.key);
      return;
    }
    if (
      message.__artifact === "unsubscribe" && typeof message.key === "string"
    ) {
      subscribedKeys.delete(message.key);
      return;
    }
    if (message.__artifact !== "call") return;
    const id = message.id;
    if (typeof id !== "number" || typeof message.method !== "string") return;
    const args: unknown[] = Array.isArray(message.args) ? message.args : [];
    const run = async (): Promise<unknown> => {
      const base = `/api/artifacts/${encodeURIComponent(artifact.id)}`;
      switch (message.method) {
        case "data.get": {
          const key = args[0];
          if (typeof key !== "string") {
            throw new Error("data.get expects a string key");
          }
          const res = await api(
            token,
            `${base}/data/item?key=${encodeURIComponent(key)}`,
          );
          if (res.status === 404) return undefined;
          if (!res.ok) {
            throw await responseError(res, `data.get failed (${res.status})`);
          }
          return await res.json();
        }
        case "data.set": {
          const key = args[0];
          const value = args[1];
          if (typeof key !== "string") {
            throw new Error("data.set expects a string key");
          }
          if (value === undefined) {
            throw new Error(
              "data.set expects a JSON value; use delete to remove a key",
            );
          }
          await apiJson(
            token,
            `${base}/data/item?key=${encodeURIComponent(key)}`,
            {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ value, clientId }),
            },
          );
          return null;
        }
        case "data.delete": {
          const key = args[0];
          if (typeof key !== "string") {
            throw new Error("data.delete expects a string key");
          }
          const res = await api(
            token,
            `${base}/data/item?key=${encodeURIComponent(key)}&clientId=${
              encodeURIComponent(clientId)
            }`,
            { method: "DELETE" },
          );
          if (res.status === 404) return null;
          if (!res.ok) {
            throw await responseError(
              res,
              `data.delete failed (${res.status})`,
            );
          }
          return null;
        }
        case "data.list": {
          return await apiJson(token, `${base}/data`);
        }
        default:
          throw new Error(`Unknown data method: ${String(message.method)}`);
      }
    };
    run().then(
      (result) => reply(id, true, result),
      (error: unknown) =>
        reply(
          id,
          false,
          undefined,
          error instanceof Error ? error.message : String(error),
        ),
    );
  });

  subscribeEvents(
    token,
    (event: HostEvent) => {
      if (
        event.type === "artifact.updated" && event.artifact.id === artifact.id
      ) {
        document.title = event.artifact.title;
        iframe.title = event.artifact.title;
        return;
      }
      if (event.type === "files" && event.artifactId === artifact.id) {
        if (event.version !== loadedVersion) loadVersion(event.version);
        return;
      }
      if (event.type === "data" && event.artifactId === artifact.id) {
        if (event.clientId === clientId) return;
        if (event.clear) {
          iframe.contentWindow?.postMessage({
            __artifact: "change",
            clear: true,
          }, "*");
          return;
        }
        if (typeof event.key === "string") {
          iframe.contentWindow?.postMessage(
            {
              __artifact: "change",
              key: event.key,
              value: event.value,
              deleted: event.deleted === true,
            },
            "*",
          );
        }
        return;
      }
      if (event.type === "artifact.deleted" && event.id === artifact.id) {
        window.location.assign("/");
      }
    },
    (connected) => {
      setStatus(status, connected);
      if (!connected) {
        hadDisconnect = true;
      } else if (hadDisconnect) {
        hadDisconnect = false;
        void (async () => {
          await syncVersion();
          await resyncData();
        })();
      }
    },
  );

  loadVersion(artifact.version);

  let syncTimer: number | undefined;
  window.addEventListener("focus", () => {
    window.clearTimeout(syncTimer);
    syncTimer = window.setTimeout(() => void syncVersion(), 50);
  });
}

function main(): void {
  const config = pageConfig();
  if (config.page === "library") {
    if (!config.token) throw new Error("Missing token");
    initLibrary(config.token);
    return;
  }
  if (config.page === "not-found") return;
  if (!config.token || !config.artifact) {
    throw new Error("Missing page configuration");
  }
  if (config.page === "html") initHtmlPage(config.token, config.artifact);
}

main();
