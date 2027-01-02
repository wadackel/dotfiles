import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { normalizeSheets, recalculateSheets, type Sheet } from "./sheet.ts";

export type ArtifactKind = "html" | "sheet";

export interface ArtifactMeta {
  id: string;
  title: string;
  kind: ArtifactKind;
  createdAt: number;
  updatedAt: number;
  version: number;
}

export interface FileEntry {
  path: string;
  bytes: Uint8Array;
}

export interface FileUpload {
  path: string;
  data: string;
}

export class ArtifactError extends Error {
  status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "ArtifactError";
    this.status = status;
  }
}

export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
const DATA_KEY_REJECT = new Set(["__proto__", "constructor", "prototype"]);

function atomicWrite(path: string, data: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

function normalizeRelativePath(raw: string): string {
  if (typeof raw !== "string") throw new ArtifactError("Invalid file path");
  const clean = raw.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(
    /^\/+/,
    "",
  );
  if (!clean || clean.includes("\0")) {
    throw new ArtifactError(`Invalid file path: ${JSON.stringify(raw)}`);
  }
  const segments = clean.split("/");
  if (segments.some((part) => !part || part === "." || part === "..")) {
    throw new ArtifactError(
      `File path must stay relative: ${JSON.stringify(raw)}`,
    );
  }
  return segments.join("/");
}

function validateTitle(value: unknown): string {
  if (typeof value !== "string") throw new ArtifactError("Title is required");
  const title = value.trim();
  if (!title) throw new ArtifactError("Title must not be empty");
  if (title.length > 200) throw new ArtifactError("Title is too long");
  return title;
}

function decodeUploads(uploads: unknown): FileEntry[] {
  if (!Array.isArray(uploads) || uploads.length === 0) {
    throw new ArtifactError("At least one file is required");
  }
  const seen = new Set<string>();
  const files: FileEntry[] = [];
  let total = 0;
  for (const item of uploads) {
    if (!item || typeof item !== "object") {
      throw new ArtifactError("Invalid file entry");
    }
    const upload = item as Partial<FileUpload>;
    if (typeof upload.path !== "string" || typeof upload.data !== "string") {
      throw new ArtifactError("Invalid file entry");
    }
    const clean = normalizeRelativePath(upload.path);
    if (seen.has(clean)) {
      throw new ArtifactError(`Duplicate file path: ${clean}`);
    }
    seen.add(clean);
    const bytes = Buffer.from(upload.data, "base64");
    if (bytes.byteLength > MAX_FILE_BYTES) {
      throw new ArtifactError(
        `File is too large (limit ${MAX_FILE_BYTES} bytes): ${clean}`,
        413,
      );
    }
    total += bytes.byteLength;
    if (total > MAX_TOTAL_BYTES) {
      throw new ArtifactError(
        `Artifact is too large (limit ${MAX_TOTAL_BYTES} bytes)`,
        413,
      );
    }
    files.push({ path: clean, bytes });
  }
  if (!seen.has("index.html")) {
    throw new ArtifactError("An HTML artifact needs index.html at its root");
  }
  return files;
}

function writeFilesAtomic(artifactDir: string, files: FileEntry[]): void {
  const filesDir = join(artifactDir, "files");
  const staging = join(
    artifactDir,
    `.files-staging-${randomBytes(4).toString("hex")}`,
  );
  const backup = join(
    artifactDir,
    `.files-backup-${randomBytes(4).toString("hex")}`,
  );
  mkdirSync(staging, { recursive: true });
  try {
    for (const file of files) {
      const dest = join(staging, ...file.path.split("/"));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, file.bytes);
    }
    const hadExisting = existsSync(filesDir);
    if (hadExisting) renameSync(filesDir, backup);
    try {
      renameSync(staging, filesDir);
    } catch (error) {
      if (hadExisting) renameSync(backup, filesDir);
      throw error;
    }
    if (hadExisting) rmSync(backup, { recursive: true, force: true });
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

function readDirectoryFiles(baseDir: string): FileEntry[] {
  if (!existsSync(baseDir)) return [];
  const out: FileEntry[] = [];
  const walk = (current: string, prefix: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile()) {
        out.push({ path: rel, bytes: readFileSync(full) });
      }
    }
  };
  walk(baseDir, "");
  return out;
}

export function mimeFor(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".map": "application/json; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".xml": "application/xml; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    ".wasm": "application/wasm",
    ".mp3": "audio/mpeg",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".pdf": "application/pdf",
    ".csv": "text/csv; charset=utf-8",
  };
  return map[ext] ?? "application/octet-stream";
}

export class ArtifactStore {
  readonly dataDir: string;
  readonly artifactsDir: string;
  readonly token: string;

  constructor(dataDir: string) {
    this.dataDir = resolve(dataDir);
    this.artifactsDir = join(this.dataDir, "artifacts");
    mkdirSync(this.artifactsDir, { recursive: true });
    this.token = this.loadOrCreateToken();
  }

  private loadOrCreateToken(): string {
    const file = join(this.dataDir, "token");
    if (existsSync(file)) {
      chmodSync(file, 0o600);
      const token = readFileSync(file, "utf8").trim();
      if (token) return token;
    }
    const token = randomBytes(24).toString("base64url");
    const tmp = `${file}.tmp-${randomBytes(4).toString("hex")}`;
    writeFileSync(tmp, `${token}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
    chmodSync(file, 0o600);
    return token;
  }

  private artifactDir(id: string): string {
    if (!/^art_[A-Za-z0-9_-]+$/.test(id)) {
      throw new ArtifactError("Invalid artifact ID", 404);
    }
    return join(this.artifactsDir, id);
  }

  private metaPath(id: string): string {
    return join(this.artifactDir(id), "meta.json");
  }

  private readMetaFile(id: string): ArtifactMeta | undefined {
    const file = this.metaPath(id);
    if (!existsSync(file)) return undefined;
    try {
      return JSON.parse(readFileSync(file, "utf8")) as ArtifactMeta;
    } catch {
      return undefined;
    }
  }

  private writeMeta(meta: ArtifactMeta): void {
    atomicWrite(this.metaPath(meta.id), JSON.stringify(meta, null, 2));
  }

  private requireMeta(id: string): ArtifactMeta {
    const meta = this.readMetaFile(id);
    if (!meta) throw new ArtifactError(`Artifact not found: ${id}`, 404);
    return meta;
  }

  private requireKind(id: string, kind: ArtifactKind): ArtifactMeta {
    const meta = this.requireMeta(id);
    if (meta.kind !== kind) {
      throw new ArtifactError(`Artifact ${id} is not a ${kind} artifact`);
    }
    return meta;
  }

  list(): ArtifactMeta[] {
    const metas: ArtifactMeta[] = [];
    for (
      const entry of readdirSync(this.artifactsDir, { withFileTypes: true })
    ) {
      if (!entry.isDirectory() || !entry.name.startsWith("art_")) continue;
      const meta = this.readMetaFile(entry.name);
      if (meta) metas.push(meta);
    }
    return metas.sort((a, b) =>
      b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)
    );
  }

  get(id: string): ArtifactMeta {
    return this.requireMeta(id);
  }

  private newId(): string {
    for (;;) {
      const id = `art_${randomBytes(12).toString("base64url")}`;
      if (!existsSync(join(this.artifactsDir, id))) return id;
    }
  }

  createHtml(titleInput: unknown, uploads: unknown): ArtifactMeta {
    const title = validateTitle(titleInput);
    const files = decodeUploads(uploads);
    const id = this.newId();
    const now = Date.now();
    const meta: ArtifactMeta = {
      id,
      title,
      kind: "html",
      createdAt: now,
      updatedAt: now,
      version: 1,
    };
    const dir = this.artifactDir(id);
    mkdirSync(dir, { recursive: true });
    try {
      writeFilesAtomic(dir, files);
      this.writeMeta(meta);
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
    return meta;
  }

  updateHtml(
    id: string,
    input: { title?: unknown; uploads?: unknown },
  ): { meta: ArtifactMeta; filesChanged: boolean } {
    const existing = this.requireKind(id, "html");
    const title = input.title === undefined
      ? existing.title
      : validateTitle(input.title);
    const files = input.uploads === undefined
      ? undefined
      : decodeUploads(input.uploads);
    if (!files && title === existing.title) {
      return { meta: existing, filesChanged: false };
    }
    if (files) writeFilesAtomic(this.artifactDir(id), files);
    const meta: ArtifactMeta = {
      ...existing,
      title,
      updatedAt: Date.now(),
      // A title-only edit changes neither files nor the content revision used
      // by open viewers to decide whether to reload the iframe.
      version: files ? existing.version + 1 : existing.version,
    };
    this.writeMeta(meta);
    return { meta, filesChanged: files !== undefined };
  }

  readFiles(id: string): FileEntry[] {
    this.requireKind(id, "html");
    return readDirectoryFiles(join(this.artifactDir(id), "files"));
  }

  getFile(id: string, subpath: string): FileEntry {
    const meta = this.requireKind(id, "html");
    const clean = normalizeRelativePath(subpath || "index.html");
    const base = join(this.artifactDir(meta.id), "files");
    const target = resolve(base, ...clean.split("/"));
    if (!target.startsWith(base + sep) && target !== base) {
      throw new ArtifactError("Invalid file path");
    }
    if (!existsSync(target) || !statSync(target).isFile()) {
      throw new ArtifactError(`File not found: ${clean}`, 404);
    }
    return { path: clean, bytes: readFileSync(target) };
  }

  delete(id: string): ArtifactMeta {
    const meta = this.requireMeta(id);
    rmSync(this.artifactDir(id), { recursive: true, force: true });
    return meta;
  }

  private dataPath(id: string): string {
    return join(this.artifactDir(id), "data.json");
  }

  getData(id: string): Record<string, unknown> {
    this.requireMeta(id);
    const file = this.dataPath(id);
    if (!existsSync(file)) return {};
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }

  getDataKey(id: string, key: string): { exists: boolean; value?: unknown } {
    const data = this.getData(id);
    if (!Object.hasOwn(data, key)) return { exists: false };
    return { exists: true, value: data[key] };
  }

  private writeData(id: string, data: Record<string, unknown>): void {
    atomicWrite(this.dataPath(id), JSON.stringify(data));
    const meta = this.requireMeta(id);
    meta.updatedAt = Date.now();
    this.writeMeta(meta);
  }

  setDataKey(id: string, key: string, value: unknown): boolean {
    this.requireMeta(id);
    if (typeof key !== "string" || key.length === 0) {
      throw new ArtifactError("Data key is required");
    }
    if (key.length > 200) throw new ArtifactError("Data key is too long");
    if (DATA_KEY_REJECT.has(key)) {
      throw new ArtifactError(`Reserved data key: ${key}`);
    }
    const data = this.getData(id);
    if (Object.hasOwn(data, key) && isDeepStrictEqual(data[key], value)) {
      return false;
    }
    Object.defineProperty(data, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    this.writeData(id, data);
    return true;
  }

  deleteDataKey(id: string, key: string): boolean {
    this.requireMeta(id);
    const data = this.getData(id);
    if (!Object.hasOwn(data, key)) return false;
    delete data[key];
    this.writeData(id, data);
    return true;
  }

  clearData(id: string): void {
    this.requireMeta(id);
    this.writeData(id, {});
  }

  private sheetPath(id: string): string {
    return join(this.artifactDir(id), "sheet.json");
  }

  createSheet(titleInput: unknown, sheetsInput: unknown): ArtifactMeta {
    const title = validateTitle(titleInput);
    const sheets = recalculateSheets(normalizeSheets(sheetsInput));
    const id = this.newId();
    const now = Date.now();
    const meta: ArtifactMeta = {
      id,
      title,
      kind: "sheet",
      createdAt: now,
      updatedAt: now,
      version: 1,
    };
    const dir = this.artifactDir(id);
    mkdirSync(dir, { recursive: true });
    try {
      atomicWrite(this.sheetPath(id), JSON.stringify({ sheets }));
      this.writeMeta(meta);
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
    return meta;
  }

  getSheet(id: string): { meta: ArtifactMeta; sheets: Sheet[] } {
    const meta = this.requireKind(id, "sheet");
    const file = this.sheetPath(id);
    if (!existsSync(file)) {
      throw new ArtifactError("Sheet data is missing", 500);
    }
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      sheets?: unknown;
    };
    const sheets = normalizeSheets(parsed.sheets);
    return { meta, sheets };
  }

  saveSheet(
    id: string,
    sheetsInput: unknown,
  ): { meta: ArtifactMeta; sheets: Sheet[]; changed: boolean } {
    const existing = this.requireKind(id, "sheet");
    const incoming = recalculateSheets(normalizeSheets(sheetsInput));
    const { sheets: current } = this.getSheet(id);
    if (isDeepStrictEqual(incoming, current)) {
      return { meta: existing, sheets: current, changed: false };
    }
    const meta: ArtifactMeta = {
      ...existing,
      updatedAt: Date.now(),
      version: existing.version + 1,
    };
    atomicWrite(this.sheetPath(id), JSON.stringify({ sheets: incoming }));
    this.writeMeta(meta);
    return { meta, sheets: incoming, changed: true };
  }

  updateMetaTitle(id: string, titleInput: unknown): ArtifactMeta {
    const existing = this.requireMeta(id);
    const title = validateTitle(titleInput);
    if (title === existing.title) return existing;
    const meta: ArtifactMeta = {
      ...existing,
      title,
      updatedAt: Date.now(),
      version: existing.version,
    };
    this.writeMeta(meta);
    return meta;
  }
}
