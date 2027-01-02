#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null

// Artifact host: serves the library, artifact pages, data API, sheet API and SSE.
// Runs as a launchd agent on loopback; Tailscale Serve exposes it on the tailnet.

import {
  defaultBaseUrl,
  defaultDataDir,
  defaultHostPort,
  defaultWebDir,
} from "./config.ts";
import { errorMessage, startHost } from "./server.ts";

const dataDir = defaultDataDir();
const host = await startHost({
  dataDir,
  webDir: defaultWebDir(dataDir),
  baseUrl: defaultBaseUrl(),
  port: defaultHostPort(),
  hostname: "127.0.0.1",
});

console.log(`artifact host listening on ${host.url} (public ${host.baseUrl})`);

let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  console.log(`artifact host stopping (${signal})`);
  try {
    await host.close();
    process.exit(0);
  } catch (error) {
    console.error(`artifact host shutdown failed: ${errorMessage(error)}`);
    process.exit(1);
  }
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
