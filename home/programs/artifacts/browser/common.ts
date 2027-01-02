/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

export interface PageArtifact {
  id: string;
  title: string;
  kind: "html" | "sheet";
  version: number;
}

export interface PageConfig {
  page: "library" | "html" | "sheet" | "not-found";
  token?: string;
  artifact?: PageArtifact;
}

declare global {
  interface Window {
    __ARTIFACT_PAGE__?: PageConfig;
  }
}

export type HostEvent =
  | {
    type: "artifact.created" | "artifact.updated";
    artifact: { id: string; title: string; kind: string; updatedAt: number };
  }
  | { type: "artifact.deleted"; id: string }
  | { type: "files"; artifactId: string; version: number }
  | {
    type: "data";
    artifactId: string;
    key?: string;
    value?: unknown;
    deleted?: boolean;
    clear?: boolean;
    clientId?: string;
  }
  | {
    type: "sheet";
    artifactId: string;
    version: number;
    clientId: string | null;
  };

export function pageConfig(): PageConfig {
  const embedded = document.getElementById("artifact-page-config");
  if (embedded?.textContent) {
    return JSON.parse(embedded.textContent) as PageConfig;
  }
  const config = window.__ARTIFACT_PAGE__;
  if (!config) throw new Error("Missing page configuration");
  return config;
}

export async function api(
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  return fetch(path, { ...init, headers, cache: "no-store" });
}

export class ApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export async function responseError(
  res: Response,
  fallback: string,
): Promise<ApiError> {
  let message = fallback;
  try {
    const body = await res.json();
    if (body && typeof body.error === "string" && body.error) {
      message = body.error;
    }
  } catch {
    // Keep the fallback status message.
  }
  return new ApiError(message, res.status);
}

export async function apiJson<T = any>(
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const res = await api(token, path, init);
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const body = await res.json();
      if (body && typeof body.error === "string") message = body.error;
    } catch {
      // Keep the status message.
    }
    throw new ApiError(message, res.status);
  }
  return (await res.json()) as T;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/** Subscribes to the host SSE stream with fetch streaming, reconnecting on failure. */
export function subscribeEvents(
  token: string,
  onEvent: (event: HostEvent) => void,
  onStatus: (connected: boolean) => void,
): () => void {
  let stopped = false;
  let controller: AbortController | undefined;
  let backoff = 500;
  const run = async () => {
    while (!stopped) {
      controller = new AbortController();
      try {
        const res = await fetch("/api/events", {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "text/event-stream",
          },
          cache: "no-store",
          signal: controller.signal,
        });
        if (!res.ok || !res.body) {
          throw new Error(`events connection failed (${res.status})`);
        }
        onStatus(true);
        backoff = 500;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (!stopped) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundary = buffer.indexOf("\n\n");
          while (boundary >= 0) {
            const block = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const data = block
              .split("\n")
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trimStart())
              .join("\n");
            if (data) {
              try {
                onEvent(JSON.parse(data) as HostEvent);
              } catch {
                // Ignore malformed events.
              }
            }
            boundary = buffer.indexOf("\n\n");
          }
        }
      } catch {
        // Reconnect below.
      }
      if (stopped) break;
      onStatus(false);
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 5000);
    }
  };
  void run();
  return () => {
    stopped = true;
    controller?.abort();
  };
}

export function formatDate(epochMs: number): string {
  return new Date(epochMs).toLocaleString("ja-JP", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

export function setStatus(el: HTMLElement | null, connected: boolean): void {
  if (!el) return;
  el.hidden = connected;
}
