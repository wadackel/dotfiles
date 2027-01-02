import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_PORT = 8767;
export const DEFAULT_BASE_URL =
  "https://wadackels-mac-mini.tail0c0a07.ts.net:8444";

export function defaultDataDir(): string {
  return process.env.ARTIFACT_DATA_DIR ||
    join(homedir(), ".local/share/artifact-host");
}

export function defaultWebDir(dataDir = defaultDataDir()): string {
  return process.env.ARTIFACT_WEB_DIR || join(dataDir, "web");
}

export function defaultHostPort(): number {
  const raw = process.env.ARTIFACT_HOST_PORT;
  if (!raw) return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`ARTIFACT_HOST_PORT is not a valid port: ${raw}`);
  }
  return port;
}

export function defaultBaseUrl(): string {
  return (process.env.ARTIFACT_BASE_URL || DEFAULT_BASE_URL).replace(
    /\/+$/,
    "",
  );
}

export function defaultHostUrl(): string {
  if (process.env.ARTIFACT_HOST_URL) {
    return process.env.ARTIFACT_HOST_URL.replace(/\/+$/, "");
  }
  return `http://127.0.0.1:${defaultHostPort()}`;
}

export function tokenFile(dataDir = defaultDataDir()): string {
  return join(dataDir, "token");
}
