import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import {
  ArtifactError,
  type ArtifactMeta,
  ArtifactStore,
  mimeFor,
} from "./store.ts";
import {
  addSheet,
  createWorkbookFromSource,
  duplicateSheet,
  exportWorkbook,
  importIntoWorkbook,
  mergeWorkbooks,
  normalizeSheets,
  parseInputRows,
  readSheets,
  removeSheet,
  renameSheet,
  rewriteRenamedSheets,
  SheetError,
  sheetSourceFormat,
  writeSheetRange,
} from "./sheet.ts";
import {
  escapeHtml,
  htmlArtifactHtml,
  injectRuntime,
  libraryHtml,
  notFoundHtml,
  sheetArtifactHtml,
} from "./pages.ts";

export interface HostOptions {
  dataDir: string;
  baseUrl?: string;
  webDir?: string;
  port?: number;
  hostname?: string;
  quiet?: boolean;
}

export interface HostServer {
  url: string;
  port: number;
  baseUrl: string;
  store: ArtifactStore;
  close(): Promise<void>;
}

type HostEvent =
  | { type: "artifact.created" | "artifact.updated"; artifact: ArtifactMeta }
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

const JSON_LIMIT = 16 * 1024 * 1024;
// Sheet saves carry both the incoming workbook and the stale-client base, so a
// valid workbook near the cell limit can exceed the old 150MB request ceiling.
const UPLOAD_JSON_LIMIT = 512 * 1024 * 1024;
const SHEET_UPLOAD_LIMIT = 64 * 1024 * 1024;
const SHEET_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'";

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.byteLength,
    "cache-control": "no-store",
  });
  res.end(body);
}

function sendText(
  res: ServerResponse,
  status: number,
  text: string,
  type = "text/plain; charset=utf-8",
): void {
  const body = Buffer.from(text);
  res.writeHead(status, {
    "content-type": type,
    "content-length": body.byteLength,
    "cache-control": "no-store",
  });
  res.end(body);
}

function sendHtml(
  res: ServerResponse,
  status: number,
  html: string,
  extraHeaders: Record<string, string> = {},
): void {
  const body = Buffer.from(html);
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": body.byteLength,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  });
  res.end(body);
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > limit) {
      throw new ArtifactError("Request body is too large", 413);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readJson(
  req: IncomingMessage,
  limit = JSON_LIMIT,
): Promise<any> {
  const buf = await readBody(req, limit);
  if (buf.byteLength === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString("utf8"));
  } catch {
    throw new ArtifactError("Invalid JSON body");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ArtifactError("JSON body must be an object");
  }
  return parsed;
}

function decodeSegments(rawPath: string): string[] {
  const out: string[] = [];
  for (const raw of rawPath.split("/")) {
    if (raw === "") continue;
    try {
      out.push(decodeURIComponent(raw));
    } catch {
      throw new ArtifactError("Invalid URL encoding");
    }
  }
  return out;
}

function withUrl(
  meta: ArtifactMeta,
  baseUrl: string,
): ArtifactMeta & { url: string } {
  return { ...meta, url: `${baseUrl}/a/${encodeURIComponent(meta.id)}/` };
}

export async function startHost(options: HostOptions): Promise<HostServer> {
  const store = new ArtifactStore(options.dataDir);
  const webDir = options.webDir ?? join(options.dataDir, "web");
  const hostname = options.hostname ?? "127.0.0.1";
  const port = options.port ?? 0;
  const sseClients = new Set<ServerResponse>();
  const locks = new Map<string, Promise<void>>();

  const withLock = async <T>(
    id: string,
    fn: () => T | Promise<T>,
  ): Promise<T> => {
    const previous = locks.get(id) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = previous.then(() => current);
    locks.set(id, next);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (locks.get(id) === next) locks.delete(id);
    }
  };

  const broadcast = (event: HostEvent) => {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  let baseUrl = options.baseUrl?.replace(/\/+$/, "") ?? "";

  const hostAllowed = (req: IncomingMessage): boolean => {
    const host = (req.headers.host ?? "").toLowerCase();
    if (!host) return false;
    if (/^(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(host)) return true;
    if (!baseUrl) return false;
    try {
      const publicUrl = new URL(baseUrl);
      return host === publicUrl.host.toLowerCase() ||
        host === publicUrl.hostname.toLowerCase();
    } catch {
      return false;
    }
  };

  const requireAuth = (req: IncomingMessage): void => {
    const header = req.headers.authorization ?? "";
    if (header !== `Bearer ${store.token}`) {
      throw new ArtifactError("Unauthorized", 401);
    }
  };

  const serveWebAsset = (res: ServerResponse, name: string) => {
    if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
      throw new ArtifactError("Not found", 404);
    }
    const file = join(webDir, name);
    if (!existsSync(file) || !statSync(file).isFile()) {
      sendText(res, 404, "Not found");
      return;
    }
    const bytes = readFileSync(file);
    const ext = extname(name);
    const type = ext === ".js"
      ? "text/javascript; charset=utf-8"
      : ext === ".css"
      ? "text/css; charset=utf-8"
      : ext === ".map"
      ? "application/json; charset=utf-8"
      : "application/octet-stream";
    res.writeHead(200, {
      "content-type": type,
      "content-length": bytes.byteLength,
      "cache-control": "no-cache",
    });
    res.end(bytes);
  };

  const handleSheetRoute = async (
    req: IncomingMessage,
    res: ServerResponse,
    id: string,
    tail: string[],
    url: URL,
  ): Promise<boolean> => {
    const method = req.method ?? "GET";
    if (tail[0] !== "sheet") return false;
    const sub = tail[1] ?? "";
    if (sub === "" && method === "GET") {
      const { meta, sheets } = store.getSheet(id);
      sendJson(res, 200, {
        meta: withUrl(meta, baseUrl),
        version: meta.version,
        sheets,
      });
      return true;
    }
    if (sub === "" && method === "PUT") {
      const body = await readJson(req, UPLOAD_JSON_LIMIT);
      const result = await withLock(id, () => {
        const current = store.getSheet(id);
        let next = body.sheets;
        let merged = false;
        let rewrittenChanged = false;
        if (
          typeof body.baseVersion === "number" &&
          body.baseVersion !== current.meta.version &&
          body.baseSheets !== undefined
        ) {
          const base = normalizeSheets(body.baseSheets);
          const incoming = normalizeSheets(body.sheets);
          const mergedSheets = mergeWorkbooks(base, incoming, current.sheets);
          const baseRenamed = rewriteRenamedSheets(base, mergedSheets);
          const currentRenamed = rewriteRenamedSheets(
            current.sheets,
            baseRenamed.sheets,
          );
          next = currentRenamed.sheets;
          rewrittenChanged = baseRenamed.changed || currentRenamed.changed;
          merged = true;
        } else {
          const normalized = normalizeSheets(body.sheets);
          const localRenamed = rewriteRenamedSheets(current.sheets, normalized);
          next = localRenamed.sheets;
          rewrittenChanged = localRenamed.changed;
        }
        const saved = store.saveSheet(id, next);
        if (saved.changed) {
          broadcast({
            type: "sheet",
            artifactId: id,
            version: saved.meta.version,
            clientId: typeof body.clientId === "string" ? body.clientId : null,
          });
        }
        return {
          version: saved.meta.version,
          changed: saved.changed,
          merged,
          ...(rewrittenChanged ? { rewritten: true } : {}),
          ...(merged || rewrittenChanged ? { sheets: saved.sheets } : {}),
        };
      });
      sendJson(res, 200, result);
      return true;
    }
    if (sub === "read" && method === "GET") {
      const { sheets } = store.getSheet(id);
      const format = (url.searchParams.get("format") ?? "json") as
        | "json"
        | "csv"
        | "tsv";
      if (!["json", "csv", "tsv"].includes(format)) {
        throw new ArtifactError("Unsupported format");
      }
      const text = readSheets(sheets, {
        sheet: url.searchParams.get("sheet") ?? undefined,
        range: url.searchParams.get("range") ?? undefined,
        valuesOnly: url.searchParams.get("values") === "1",
        format,
      });
      const type = format === "json"
        ? "application/json; charset=utf-8"
        : format === "csv"
        ? "text/csv; charset=utf-8"
        : "text/tab-separated-values; charset=utf-8";
      sendText(res, 200, text, type);
      return true;
    }
    if (sub === "write" && method === "POST") {
      const range = url.searchParams.get("range");
      if (!range) throw new ArtifactError("range is required");
      const format = (url.searchParams.get("format") ?? "json") as
        | "json"
        | "csv"
        | "tsv";
      if (!["json", "csv", "tsv"].includes(format)) {
        throw new ArtifactError("Unsupported format");
      }
      const body = await readBody(req, JSON_LIMIT);
      const rows = parseInputRows(body.toString("utf8"), format);
      const sheetName = url.searchParams.get("sheet") ?? undefined;
      const result = await withLock(id, () => {
        const { sheets } = store.getSheet(id);
        const next = writeSheetRange(sheets, {
          sheet: sheetName,
          range,
          rows,
        });
        const saved = store.saveSheet(id, next);
        if (saved.changed) {
          broadcast({
            type: "sheet",
            artifactId: id,
            version: saved.meta.version,
            clientId: null,
          });
        }
        return { version: saved.meta.version, changed: saved.changed };
      });
      sendJson(res, 200, result);
      return true;
    }
    if (sub === "ops" && method === "POST") {
      const body = await readJson(req);
      const op = body.op;
      const name = typeof body.name === "string" ? body.name : "";
      const result = await withLock(id, () => {
        const { sheets } = store.getSheet(id);
        let next = sheets;
        let appliedName = name.trim();
        if (op === "add") next = addSheet(sheets, name);
        else if (op === "rename") {
          next = renameSheet(sheets, name, String(body.to ?? ""));
          appliedName = String(body.to ?? "").trim();
        } else if (op === "remove") next = removeSheet(sheets, name);
        else if (op === "duplicate") {
          next = duplicateSheet(
            sheets,
            name,
            typeof body.as === "string" ? body.as : undefined,
          );
        } else throw new ArtifactError("Unknown sheet operation");
        const saved = store.saveSheet(id, next);
        if (op === "add" || op === "duplicate") {
          const previousIds = new Set(sheets.map((sheet) => sheet.id));
          appliedName = saved.sheets.find((sheet) =>
            !previousIds.has(sheet.id)
          )?.name ?? appliedName;
        }
        if (saved.changed) {
          broadcast({
            type: "sheet",
            artifactId: id,
            version: saved.meta.version,
            clientId: null,
          });
        }
        return {
          version: saved.meta.version,
          changed: saved.changed,
          name: appliedName,
          sheets: saved.sheets.map((sheet) => ({
            name: sheet.name,
            id: sheet.id,
            order: sheet.order,
          })),
        };
      });
      sendJson(res, 200, result);
      return true;
    }
    if (sub === "import" && method === "POST") {
      const filename = url.searchParams.get("filename") ?? "";
      if (!filename) throw new ArtifactError("filename is required");
      sheetSourceFormat(filename);
      const bytes = await readBody(req, SHEET_UPLOAD_LIMIT);
      const targetSheet = url.searchParams.get("sheet") ?? undefined;
      const result = await withLock(id, async () => {
        const { sheets } = store.getSheet(id);
        const imported = await importIntoWorkbook(sheets, {
          filename,
          bytes,
          sheetName: targetSheet,
        });
        const saved = store.saveSheet(id, imported.sheets);
        if (saved.changed) {
          broadcast({
            type: "sheet",
            artifactId: id,
            version: saved.meta.version,
            clientId: null,
          });
        }
        return {
          version: saved.meta.version,
          changed: saved.changed,
          warnings: imported.warnings,
        };
      });
      sendJson(res, 200, result);
      return true;
    }
    if (sub === "export" && method === "GET") {
      const format = (url.searchParams.get("format") ?? "xlsx") as
        | "xlsx"
        | "csv"
        | "tsv";
      if (!["xlsx", "csv", "tsv"].includes(format)) {
        throw new ArtifactError("Unsupported format");
      }
      const { meta, sheets } = store.getSheet(id);
      const bytes = await exportWorkbook(
        sheets,
        format,
        url.searchParams.get("sheet") ?? undefined,
      );
      const type = format === "xlsx"
        ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        : format === "csv"
        ? "text/csv; charset=utf-8"
        : "text/tab-separated-values; charset=utf-8";
      const safeTitle = meta.title.replace(/[\\/:*?"<>|]/g, "_").slice(0, 80) ||
        "sheet";
      res.writeHead(200, {
        "content-type": type,
        "content-length": bytes.byteLength,
        "content-disposition": `attachment; filename="${
          encodeURIComponent(safeTitle)
        }.${format}"`,
        "cache-control": "no-store",
      });
      res.end(Buffer.from(bytes));
      return true;
    }
    return false;
  };

  const handleApi = async (
    req: IncomingMessage,
    res: ServerResponse,
    segments: string[],
    url: URL,
  ): Promise<void> => {
    requireAuth(req);
    const method = req.method ?? "GET";

    if (segments.length === 2 && segments[1] === "events" && method === "GET") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      res.flushHeaders?.();
      res.write(": connected\n\n");
      sseClients.add(res);
      req.on("close", () => {
        sseClients.delete(res);
      });
      return;
    }

    if (segments.length === 2 && segments[1] === "artifacts") {
      if (method === "GET") {
        sendJson(res, 200, store.list().map((meta) => withUrl(meta, baseUrl)));
        return;
      }
      if (method === "POST") {
        const body = await readJson(req, UPLOAD_JSON_LIMIT);
        const meta = store.createHtml(body.title, body.files);
        broadcast({ type: "artifact.created", artifact: meta });
        sendJson(res, 201, withUrl(meta, baseUrl));
        return;
      }
    }

    if (
      segments.length === 2 && segments[1] === "sheets" && method === "POST"
    ) {
      const title = url.searchParams.get("title") ?? "";
      const filename = url.searchParams.get("filename") ?? "";
      if (!filename) throw new ArtifactError("filename is required");
      sheetSourceFormat(filename);
      const bytes = await readBody(req, SHEET_UPLOAD_LIMIT);
      const created = await createWorkbookFromSource({
        filename,
        bytes,
        sheetName: url.searchParams.get("name") ?? undefined,
      });
      const meta = store.createSheet(title, created.sheets);
      broadcast({ type: "artifact.created", artifact: meta });
      sendJson(res, 201, {
        ...withUrl(meta, baseUrl),
        warnings: created.warnings,
      });
      return;
    }

    if (segments.length >= 3 && segments[1] === "artifacts") {
      const id = segments[2]!;
      const tail = segments.slice(3);
      if (tail.length === 0) {
        if (method === "GET") {
          sendJson(res, 200, withUrl(store.get(id), baseUrl));
          return;
        }
        if (method === "PATCH") {
          const body = await readJson(req, UPLOAD_JSON_LIMIT);
          const meta = store.get(id);
          if (meta.kind === "html") {
            const updated = store.updateHtml(id, {
              title: body.title,
              uploads: body.files,
            });
            broadcast({ type: "artifact.updated", artifact: updated.meta });
            if (updated.filesChanged) {
              broadcast({
                type: "files",
                artifactId: id,
                version: updated.meta.version,
              });
            }
            sendJson(res, 200, withUrl(updated.meta, baseUrl));
            return;
          }
          if (body.files !== undefined) {
            throw new ArtifactError(
              "Files can only be updated on HTML artifacts",
            );
          }
          const titled = store.updateMetaTitle(id, body.title);
          broadcast({ type: "artifact.updated", artifact: titled });
          sendJson(res, 200, withUrl(titled, baseUrl));
          return;
        }
        if (method === "DELETE") {
          const meta = store.delete(id);
          broadcast({ type: "artifact.deleted", id: meta.id });
          res.writeHead(204, { "cache-control": "no-store" });
          res.end();
          return;
        }
      }
      if (tail.length === 1 && tail[0] === "files" && method === "GET") {
        const files = store.readFiles(id).map((file) => ({
          path: file.path,
          data: Buffer.from(file.bytes).toString("base64"),
        }));
        sendJson(res, 200, { files });
        return;
      }
      if (tail[0] === "data") {
        if (tail.length === 1) {
          if (method === "GET") {
            sendJson(res, 200, store.getData(id));
            return;
          }
          if (method === "DELETE") {
            store.clearData(id);
            broadcast({ type: "data", artifactId: id, clear: true });
            res.writeHead(204, { "cache-control": "no-store" });
            res.end();
            return;
          }
        }
        if (tail.length === 2 && tail[1] === "item") {
          const key = url.searchParams.get("key");
          if (!key) throw new ArtifactError("key is required");
          if (method === "GET") {
            const found = store.getDataKey(id, key);
            if (!found.exists) {
              throw new ArtifactError(`Data key not found: ${key}`, 404);
            }
            sendJson(res, 200, found.value ?? null);
            return;
          }
          if (method === "PUT") {
            const body = await readJson(req);
            if (!Object.hasOwn(body, "value")) {
              throw new ArtifactError("value is required");
            }
            const changed = store.setDataKey(id, key, body.value);
            if (changed) {
              broadcast({
                type: "data",
                artifactId: id,
                key,
                value: body.value,
                clientId: typeof body.clientId === "string"
                  ? body.clientId
                  : undefined,
              });
            }
            sendJson(res, 200, { key, value: body.value, changed });
            return;
          }
          if (method === "DELETE") {
            const deleted = store.deleteDataKey(id, key);
            if (!deleted) {
              throw new ArtifactError(`Data key not found: ${key}`, 404);
            }
            const clientId = url.searchParams.get("clientId") ?? undefined;
            broadcast({
              type: "data",
              artifactId: id,
              key,
              deleted: true,
              clientId,
            });
            res.writeHead(204, { "cache-control": "no-store" });
            res.end();
            return;
          }
        }
      }
      if (tail[0] === "sheet") {
        const handled = await handleSheetRoute(req, res, id, tail, url);
        if (handled) return;
      }
    }
    throw new ArtifactError("Not found", 404);
  };

  const requestHandler = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const method = req.method ?? "GET";
    const rawUrl = req.url ?? "/";
    let url: URL | undefined;
    try {
      if (!hostAllowed(req)) throw new ArtifactError("Forbidden host", 403);
      url = new URL(rawUrl, "http://localhost");
      const segments = decodeSegments(url.pathname);
      if (url.pathname === "/" && method === "GET") {
        sendHtml(res, 200, libraryHtml(store.token), {
          "content-security-policy":
            "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-src 'self'; img-src 'self' data:",
        });
        return;
      }
      if (
        segments[0] === "__web" && segments.length === 2 && method === "GET"
      ) {
        serveWebAsset(res, segments[1]!);
        return;
      }
      if (url.pathname.startsWith("/api/")) {
        if (segments[0] === "api") await handleApi(req, res, segments, url);
        else throw new ArtifactError("Not found", 404);
        return;
      }
      if (segments[0] === "a" && segments[1]) {
        const id = segments[1];
        let meta: ArtifactMeta;
        try {
          meta = store.get(id);
        } catch (error) {
          if (error instanceof ArtifactError && error.status === 404) {
            sendHtml(res, 404, notFoundHtml());
            return;
          }
          throw error;
        }
        if (segments.length === 2 && method === "GET") {
          sendHtml(
            res,
            200,
            meta.kind === "html"
              ? htmlArtifactHtml(store.token, meta)
              : sheetArtifactHtml(store.token, meta),
            meta.kind === "sheet"
              ? { "content-security-policy": SHEET_CSP }
              : {},
          );
          return;
        }
        if (segments[2] === "raw" && method === "GET") {
          const subpath = segments.slice(3).join("/") || "index.html";
          const file = store.getFile(id, subpath);
          let bytes: Buffer = Buffer.from(file.bytes);
          const isHtml = /\.html?$/i.test(file.path);
          if (isHtml) {
            bytes = Buffer.from(injectRuntime(bytes.toString("utf8")));
          }
          res.writeHead(200, {
            "content-type": mimeFor(file.path),
            "content-length": bytes.byteLength,
            "cache-control": "private, no-cache",
            "x-content-type-options": "nosniff",
            "access-control-allow-origin": "*",
            "content-security-policy":
              "sandbox allow-scripts allow-forms allow-popups",
          });
          res.end(bytes);
          return;
        }
        if (method === "GET") {
          sendHtml(res, 404, notFoundHtml());
          return;
        }
      }
      if (segments[0] === "a" && method === "GET") {
        sendHtml(res, 404, notFoundHtml());
        return;
      }
      throw new ArtifactError("Not found", 404);
    } catch (error) {
      if (res.headersSent) {
        try {
          res.end();
        } catch {
          // The connection is already gone.
        }
        return;
      }
      const apiRequest = rawUrl.startsWith("/api/");
      if (error instanceof ArtifactError || error instanceof SheetError) {
        const status = error instanceof ArtifactError ? error.status : 400;
        if (apiRequest) sendJson(res, status, { error: error.message });
        else sendText(res, status, error.message);
        return;
      }
      console.error("artifact host error:", error);
      if (apiRequest) {
        sendJson(res, 500, { error: "Internal server error" });
      } else sendText(res, 500, "Internal server error");
    }
  };

  const server: Server = createServer((req, res) => {
    void requestHandler(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, hostname, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const actualPort = typeof address === "object" && address
    ? address.port
    : port;
  baseUrl = baseUrl ||
    `http://${hostname === "0.0.0.0" ? "127.0.0.1" : hostname}:${actualPort}`;
  const url = `http://${
    hostname === "0.0.0.0" ? "127.0.0.1" : hostname
  }:${actualPort}`;

  const heartbeat = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(": ping\n\n");
      } catch {
        sseClients.delete(res);
      }
    }
  }, 15_000);
  heartbeat.unref?.();

  return {
    url,
    port: actualPort,
    baseUrl,
    store,
    close: async () => {
      clearInterval(heartbeat);
      for (const res of sseClients) {
        try {
          res.end();
        } catch {
          // Ignore.
        }
      }
      sseClients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export { escapeHtml };
