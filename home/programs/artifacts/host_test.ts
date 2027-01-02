import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../agents/lib/proc.ts";
import { injectRuntime } from "./pages.ts";
import { type HostServer, startHost } from "./server.ts";

const BUN_FLAGS = ["--no-env-file", "--no-install", "--config=/dev/null"];
const ROOT = join(import.meta.dirname, "../../..");
const CLI = join(import.meta.dirname, "cli.ts");

let hosts: HostServer[] = [];
let dirs: string[] = [];
let streams: EventStream[] = [];

afterEach(async () => {
  for (const stream of streams) stream.stop();
  streams = [];
  for (const host of hosts) await host.close();
  hosts = [];
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

async function setup(): Promise<{ host: HostServer; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), "artifact-host-test-"));
  dirs.push(dir);
  const host = await startHost({
    dataDir: dir,
    webDir: join(dir, "web"),
    baseUrl: "https://artifacts.test",
    port: 0,
  });
  hosts.push(host);
  return { host, dir };
}

function authHeaders(
  token: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return { Authorization: `Bearer ${token}`, ...extra };
}

async function api(
  host: HostServer,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${host.store.token}`);
  return fetch(`${host.url}${path}`, { ...init, headers });
}

async function apiJson(
  host: HostServer,
  path: string,
  init: RequestInit = {},
): Promise<any> {
  const res = await api(host, path, init);
  if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
  return await res.json();
}

class EventStream {
  events: any[] = [];
  private controller = new AbortController();
  private reader!: ReadableStreamDefaultReader<Uint8Array>;
  private decoder = new TextDecoder();
  private buffer = "";
  private waiters: {
    predicate: (event: any) => boolean;
    resolve: (event: any) => void;
    timer: ReturnType<typeof setTimeout>;
  }[] = [];
  ready: Promise<void>;

  constructor(url: string, token: string) {
    this.ready = this.connect(url, token);
  }

  private async connect(url: string, token: string): Promise<void> {
    const res = await fetch(`${url}/api/events`, {
      headers: authHeaders(token),
      signal: this.controller.signal,
    });
    expect(res.status).toBe(200);
    this.reader = res.body!.getReader() as any;
    void this.pump();
  }

  private async pump(): Promise<void> {
    try {
      for (;;) {
        const { done, value } = await this.reader.read();
        if (done) break;
        this.buffer += this.decoder.decode(value, { stream: true });
        let boundary = this.buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const block = this.buffer.slice(0, boundary);
          this.buffer = this.buffer.slice(boundary + 2);
          const data = block
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n");
          if (data) {
            const event = JSON.parse(data);
            this.events.push(event);
            this.flushWaiters();
          }
          boundary = this.buffer.indexOf("\n\n");
        }
      }
    } catch {
      // Aborted on stop.
    }
  }

  private flushWaiters(): void {
    for (const waiter of [...this.waiters]) {
      const index = this.events.findIndex(waiter.predicate);
      if (index >= 0) {
        const [event] = this.events.splice(index, 1);
        clearTimeout(waiter.timer);
        this.waiters = this.waiters.filter((item) => item !== waiter);
        waiter.resolve(event);
      }
    }
  }

  waitFor(predicate: (event: any) => boolean, timeoutMs = 3000): Promise<any> {
    const existing = this.events.find(predicate);
    if (existing) {
      this.events.splice(this.events.indexOf(existing), 1);
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((item) => item.timer !== timer);
        reject(new Error("timed out waiting for event"));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, timer });
    });
  }

  stop(): void {
    this.controller.abort();
  }
}

async function eventsFor(host: HostServer): Promise<EventStream> {
  const stream = new EventStream(host.url, host.store.token);
  streams.push(stream);
  await stream.ready;
  return stream;
}

function fileUploads(
  files: Record<string, string>,
): { path: string; data: string }[] {
  return Object.entries(files).map(([path, content]) => ({
    path,
    data: Buffer.from(content).toString("base64"),
  }));
}

describe("HTML artifacts and data API", () => {
  test("publishes, serves sandboxed pages, updates in place, and keeps data", async () => {
    const { host, dir } = await setup();
    const stream = await eventsFor(host);
    expect(statSync(`${dir}/token`).mode & 0o777).toBe(0o600);

    const unauthorized = await fetch(`${host.url}/api/artifacts`);
    expect(unauthorized.status).toBe(401);

    const created = await apiJson(host, "/api/artifacts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Mock one",
        files: fileUploads({
          "index.html":
            "<!doctype html><h1>Hello</h1><script>window.x = 1</script>",
          "app.js": "export const value = 1;",
        }),
      }),
    });
    expect(created.id).toMatch(/^art_/);
    expect(created.url).toBe(`https://artifacts.test/a/${created.id}/`);
    expect(created.kind).toBe("html");
    const createdEvent = await stream.waitFor((event) =>
      event.type === "artifact.created"
    );
    expect(createdEvent.artifact.id).toBe(created.id);

    const list = await apiJson(host, "/api/artifacts");
    expect(list).toHaveLength(1);
    expect(list[0].url).toBe(created.url);

    const page = await fetch(`${host.url}/a/${created.id}/`);
    expect(page.status).toBe(200);
    const pageHtml = await page.text();
    expect(pageHtml).toContain("artifact-frame");
    expect(pageHtml).toContain(
      'sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox"',
    );
    expect(pageHtml).toContain('"version":1');
    expect(pageHtml).not.toContain('src="/a/');

    const raw = await fetch(`${host.url}/a/${created.id}/raw/index.html`);
    expect(raw.status).toBe(200);
    expect(raw.headers.get("content-security-policy")).toBe(
      "sandbox allow-scripts allow-forms allow-popups",
    );
    expect(raw.headers.get("access-control-allow-origin")).toBe("*");
    const rawHtml = await raw.text();
    expect(rawHtml).toContain("<h1>Hello</h1>");
    expect(rawHtml).toContain("data-artifact-runtime");
    expect(rawHtml).toContain("Artifact.data");

    const asset = await fetch(`${host.url}/a/${created.id}/raw/app.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("javascript");
    expect(asset.headers.get("access-control-allow-origin")).toBe("*");

    const traversal = await fetch(
      `${host.url}/a/${created.id}/raw/..%2Fmeta.json`,
    );
    expect([400, 404]).toContain(traversal.status);

    // Data set/get/list/delete/clear and SSE events.
    await apiJson(host, `/api/artifacts/${created.id}/data/item?key=feedback`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: { pick: "B", memo: "ok" } }),
    });
    const dataEvent = await stream.waitFor((event) =>
      event.type === "data" && event.key === "feedback"
    );
    expect(dataEvent.value).toEqual({ pick: "B", memo: "ok" });
    const data = await apiJson(host, `/api/artifacts/${created.id}/data`);
    expect(data).toEqual({ feedback: { pick: "B", memo: "ok" } });
    const single = await api(
      host,
      `/api/artifacts/${created.id}/data/item?key=feedback`,
    );
    expect(await single.json()).toEqual({ pick: "B", memo: "ok" });

    // Updating files keeps data and bumps the version.
    const updated = await apiJson(host, `/api/artifacts/${created.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Mock one v2",
        files: fileUploads({ "index.html": "<!doctype html><h1>Updated</h1>" }),
      }),
    });
    expect(updated.version).toBe(2);
    expect(updated.title).toBe("Mock one v2");
    const filesEvent = await stream.waitFor((event) => event.type === "files");
    expect(filesEvent).toMatchObject({ artifactId: created.id, version: 2 });
    expect(await apiJson(host, `/api/artifacts/${created.id}/data`)).toEqual({
      feedback: { pick: "B", memo: "ok" },
    });
    const titleOnly = await apiJson(host, `/api/artifacts/${created.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Mock one title only" }),
    });
    expect(titleOnly.title).toBe("Mock one title only");
    expect(titleOnly.version).toBe(2);
    const titleEvent = await stream.waitFor((event) =>
      event.type === "artifact.updated" &&
      event.artifact.title === "Mock one title only"
    );
    expect(titleEvent.artifact.version).toBe(2);
    const rawUpdated = await fetch(
      `${host.url}/a/${created.id}/raw/index.html`,
    );
    expect(await rawUpdated.text()).toContain("<h1>Updated</h1>");
    const oldAsset = await fetch(`${host.url}/a/${created.id}/raw/app.js`);
    expect(oldAsset.status).toBe(404);

    // Delete data and clear.
    const deleteKey = await api(
      host,
      `/api/artifacts/${created.id}/data/item?key=feedback`,
      { method: "DELETE" },
    );
    expect(deleteKey.status).toBe(204);
    expect(
      await stream.waitFor((event) =>
        event.type === "data" && event.deleted === true
      ),
    ).toMatchObject({
      key: "feedback",
    });
    expect(await apiJson(host, `/api/artifacts/${created.id}/data`)).toEqual(
      {},
    );
    await apiJson(host, `/api/artifacts/${created.id}/data/item?key=a`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: 1 }),
    });
    const clear = await api(host, `/api/artifacts/${created.id}/data`, {
      method: "DELETE",
    });
    expect(clear.status).toBe(204);
    expect(
      await stream.waitFor((event) =>
        event.type === "data" && event.clear === true
      ),
    ).toBeTruthy();

    // Invalid publishes fail without creating anything.
    const bad = await api(host, "/api/artifacts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "bad",
        files: fileUploads({ "other.html": "x" }),
      }),
    });
    expect(bad.status).toBe(400);

    // Delete artifact.
    const deleted = await api(host, `/api/artifacts/${created.id}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(204);
    await stream.waitFor((event) =>
      event.type === "artifact.deleted" && event.id === created.id
    );
    expect((await fetch(`${host.url}/a/${created.id}/`)).status).toBe(404);
    expect((await fetch(`${host.url}/a/${created.id}/raw/index.html`)).status)
      .toBe(404);
    expect((await api(host, `/api/artifacts/${created.id}`)).status).toBe(404);
    expect(await apiJson(host, "/api/artifacts")).toEqual([]);
  });

  test("rejects unknown hosts, malformed URLs, and dangerous data keys", async () => {
    const { host } = await setup();
    const forbidden = await fetch(`${host.url}/`, {
      headers: { Host: "evil.example" },
    });
    expect(forbidden.status).toBe(403);
    const malformed = await fetch(`${host.url}/%E0%A4%A`);
    expect(malformed.status).toBe(400);
    const badApi = await fetch(`${host.url}/api/artifacts/%E0%A4%A`, {
      headers: authHeaders(host.store.token),
    });
    expect(badApi.status).toBe(400);

    const created = await apiJson(host, "/api/artifacts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Keys",
        files: fileUploads({ "index.html": "<!doctype html><p>keys" }),
      }),
    });
    const id = created.id;
    const setKey = (key: string, value: unknown) =>
      apiJson(
        host,
        `/api/artifacts/${id}/data/item?key=${encodeURIComponent(key)}`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ value }),
        },
      );
    await setKey(".", { dot: true });
    await setKey("..", { dots: true });
    await setKey("keep", 1);
    expect(await apiJson(host, `/api/artifacts/${id}/data`)).toEqual({
      ".": { dot: true },
      "..": { dots: true },
      keep: 1,
    });
    const delDot = await api(host, `/api/artifacts/${id}/data/item?key=.`, {
      method: "DELETE",
    });
    expect(delDot.status).toBe(204);
    expect(await apiJson(host, `/api/artifacts/${id}/data`)).toEqual({
      "..": { dots: true },
      keep: 1,
    });
    const delDots = await api(host, `/api/artifacts/${id}/data/item?key=..`, {
      method: "DELETE",
    });
    expect(delDots.status).toBe(204);
    expect((await api(host, `/api/artifacts/${id}`)).status).toBe(200);
    expect(await apiJson(host, `/api/artifacts/${id}/data`)).toEqual({
      keep: 1,
    });
  });

  test("rejects non-object JSON bodies and serves styled 404 pages under /a/", async () => {
    const { host } = await setup();
    const created = await apiJson(host, "/api/artifacts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Null body",
        files: fileUploads({ "index.html": "<!doctype html><p>ok" }),
      }),
    });
    const nullBody = await api(host, "/api/artifacts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "null",
    });
    expect(nullBody.status).toBe(400);
    expect((await nullBody.json() as { error: string }).error).toBe(
      "JSON body must be an object",
    );
    const nullPatch = await api(host, `/api/artifacts/${created.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: "null",
    });
    expect(nullPatch.status).toBe(400);
    for (const path of ["/a/", `/a/${created.id}/nope`]) {
      const res = await fetch(`${host.url}${path}`);
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toContain("text/html");
      const html = await res.text();
      expect(html).toContain("この artifact は見つかりません。");
    }
  });

  test("broadcasts data deletions with the acting client id", async () => {
    const { host } = await setup();
    const stream = await eventsFor(host);
    const created = await apiJson(host, "/api/artifacts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Delete owner",
        files: fileUploads({ "index.html": "<!doctype html><p>delete" }),
      }),
    });
    const id = created.id;
    await apiJson(host, `/api/artifacts/${id}/data/item?key=k`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: 1, clientId: "page-1" }),
    });
    await stream.waitFor((event) =>
      event.type === "data" && event.key === "k" && event.value === 1
    );
    const deleted = await api(
      host,
      `/api/artifacts/${id}/data/item?key=k&clientId=page-1`,
      { method: "DELETE" },
    );
    expect(deleted.status).toBe(204);
    const event = await stream.waitFor((item) =>
      item.type === "data" && item.key === "k" && item.deleted === true
    );
    expect(event.clientId).toBe("page-1");
  });
});

describe("page runtime injection", () => {
  test("inserts into a real head and keeps the doctype first without one", () => {
    const withFakeHead =
      "<html><!-- <head> --><script>const tag = '<head>';</script><head><title>x</title></head></html>";
    const injected = injectRuntime(withFakeHead);
    expect(injected.match(/data-artifact-runtime/g)).toHaveLength(1);
    expect(injected.indexOf("data-artifact-runtime")).toBeLessThan(
      injected.indexOf("<title>"),
    );

    const fragment =
      '<!doctype html>\n<meta charset="utf-8"><script>console.log("<head>")</script>';
    const fragmentInjected = injectRuntime(fragment);
    expect(fragmentInjected.startsWith("<!doctype html>")).toBe(true);
    expect(fragmentInjected.match(/data-artifact-runtime/g)).toHaveLength(1);
    expect(fragmentInjected.indexOf("data-artifact-runtime")).toBeLessThan(
      fragmentInjected.indexOf("<meta"),
    );

    const htmlNoHead =
      '<!doctype html>\n<html lang="ja"><body><script>x</script></body></html>';
    const htmlInjected = injectRuntime(htmlNoHead);
    expect(htmlInjected.startsWith("<!doctype html>")).toBe(true);
    expect(htmlInjected.indexOf("data-artifact-runtime")).toBeGreaterThan(
      htmlInjected.indexOf("<html"),
    );
    expect(htmlInjected.indexOf("data-artifact-runtime")).toBeLessThan(
      htmlInjected.indexOf("<body>"),
    );

    const templateFake =
      "<!doctype html><template><head></head></template><p>body</p>";
    const templateInjected = injectRuntime(templateFake);
    expect(templateInjected.startsWith("<!doctype html>")).toBe(true);
    expect(templateInjected.indexOf("data-artifact-runtime")).toBeLessThan(
      templateInjected.indexOf("<template>"),
    );

    const nestedTemplate =
      "<!doctype html><template><template></template><head></head></template><p>body</p>";
    const nestedInjected = injectRuntime(nestedTemplate);
    expect(nestedInjected.startsWith("<!doctype html>")).toBe(true);
    expect(nestedInjected.indexOf("data-artifact-runtime")).toBeLessThan(
      nestedInjected.indexOf("<template>"),
    );

    const rawTemplate =
      "<!doctype html><template><iframe></template></iframe><head></head></template><p>body</p>";
    const rawInjected = injectRuntime(rawTemplate);
    expect(rawInjected.startsWith("<!doctype html>")).toBe(true);
    expect(rawInjected.indexOf("data-artifact-runtime")).toBeLessThan(
      rawInjected.indexOf("<template>"),
    );
  });
});

describe("sheet API", () => {
  test("creates, reads, writes, syncs and manipulates sheets", async () => {
    const { host } = await setup();
    const stream = await eventsFor(host);

    const createdRes = await api(
      host,
      "/api/sheets?title=Tasks&filename=tasks.csv",
      {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: "name,score\nA,10\nB,20\n",
      },
    );
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as any;
    expect(created.kind).toBe("sheet");
    expect(created.url).toBe(`https://artifacts.test/a/${created.id}/`);

    const page = await fetch(`${host.url}/a/${created.id}/`);
    expect(page.headers.get("content-security-policy")).toContain(
      "script-src 'self'",
    );
    const pageBody = await page.text();
    expect(pageBody).toContain("/__web/sheet.js");
    expect(pageBody).toContain('id="artifact-page-config"');
    expect(pageBody).not.toContain("window.__ARTIFACT_PAGE__");

    const workbook = await apiJson(host, `/api/artifacts/${created.id}/sheet`);
    expect(workbook.sheets[0].name).toBe("tasks");
    expect(workbook.sheets[0].data[1][1].v).toBe(10);
    expect((await api(host, `/api/artifacts/${created.id}/files`)).status)
      .toBe(400);

    const readJson = await apiJson(
      host,
      `/api/artifacts/${created.id}/sheet/read?format=json&range=A1:B3`,
    );
    expect(readJson.sheets[0].values).toEqual([
      ["name", "score"],
      ["A", 10],
      ["B", 20],
    ]);
    const csv = await api(
      host,
      `/api/artifacts/${created.id}/sheet/read?format=csv&range=A1:B3`,
    );
    expect(await csv.text()).toBe("name,score\nA,10\nB,20\n");

    const write = await apiJson(
      host,
      `/api/artifacts/${created.id}/sheet/write?range=C1&format=json&sheet=tasks`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify([["=SUM(B2:B3)"]]),
      },
    );
    expect(write.changed).toBe(true);
    const sheetEvent = await stream.waitFor((event) =>
      event.type === "sheet" && event.clientId === null
    );
    expect(sheetEvent.version).toBe(write.version);
    const values = await apiJson(
      host,
      `/api/artifacts/${created.id}/sheet/read?format=json&range=C1`,
    );
    expect(values.sheets[0].values).toEqual([[30]]);

    // Browser-style save: identical save is ignored, a change bumps version and carries clientId.
    const current = await apiJson(host, `/api/artifacts/${created.id}/sheet`);
    const save = (sheets: any[], clientId: string) =>
      apiJson(host, `/api/artifacts/${created.id}/sheet`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sheets, clientId }),
      });
    const noop = await save(current.sheets, "client-a");
    expect(noop.changed).toBe(false);
    const changedSheets = structuredClone(current.sheets);
    changedSheets[0].data[3][0] = {
      v: "C",
      m: "C",
      ct: { fa: "General", t: "s" },
    };
    const changed = await save(changedSheets, "client-a");
    expect(changed.changed).toBe(true);
    const browserEvent = await stream.waitFor((event) =>
      event.type === "sheet" && event.clientId === "client-a"
    );
    expect(browserEvent.version).toBe(changed.version);

    const ops = (body: unknown) =>
      apiJson(host, `/api/artifacts/${created.id}/sheet/ops`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    await ops({ op: "add", name: "Summary" });
    await ops({ op: "rename", name: "Summary", to: "Totals" });
    await ops({ op: "duplicate", name: "Totals", as: "Totals copy" });
    await ops({ op: "remove", name: "Totals copy" });
    const afterOps = await apiJson(host, `/api/artifacts/${created.id}/sheet`);
    expect(afterOps.sheets.map((s: any) => s.name).sort()).toEqual([
      "Totals",
      "tasks",
    ]);

    const exported = await api(
      host,
      `/api/artifacts/${created.id}/sheet/export?format=xlsx`,
    );
    expect(exported.status).toBe(200);
    const xlsx = new Uint8Array(await exported.arrayBuffer());
    expect(Buffer.from(xlsx.slice(0, 2)).toString()).toBe("PK");

    const imported = await apiJson(
      host,
      `/api/artifacts/${created.id}/sheet/import?filename=new.xlsx`,
      {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: xlsx,
      },
    );
    expect(imported.changed).toBe(true);
    expect(imported.warnings).toEqual([]);
    const afterImport = await apiJson(
      host,
      `/api/artifacts/${created.id}/sheet`,
    );
    expect(afterImport.sheets.map((s: any) => s.name).sort()).toEqual([
      "Totals",
      "tasks",
    ]);
    const exportedCsv = await api(
      host,
      `/api/artifacts/${created.id}/sheet/export?format=csv&sheet=tasks`,
    );
    expect(await exportedCsv.text()).toContain("name,score");

    expect(
      (await api(
        host,
        `/api/artifacts/${created.id}/sheet/read?format=json&sheet=missing`,
      )).status,
    ).toBe(400);
    const broken = await api(
      host,
      `/api/artifacts/${created.id}/sheet/import?filename=broken.xlsx`,
      {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: "not a zip file",
      },
    );
    expect(broken.status).toBe(400);
    const hugeRange = await api(
      host,
      `/api/artifacts/${created.id}/sheet/read?format=json&range=A1:XFD1048576`,
    );
    expect(hugeRange.status).toBe(400);
    const removed = await api(host, `/api/artifacts/${created.id}`, {
      method: "DELETE",
    });
    expect(removed.status).toBe(204);
  });

  test("merges concurrent browser and CLI edits without losing other cells", async () => {
    const { host } = await setup();
    const createdRes = await api(
      host,
      "/api/sheets?title=Merge&filename=m.csv",
      {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: "a,b\n,\n",
      },
    );
    const created = (await createdRes.json()) as any;
    const id = created.id;
    const loaded = await apiJson(host, `/api/artifacts/${id}/sheet`);
    const baseVersion = loaded.version as number;
    const baseSheets = structuredClone(loaded.sheets);

    await apiJson(
      host,
      `/api/artifacts/${id}/sheet/write?range=B1&format=json&sheet=m`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify([["CLI"]]),
      },
    );
    const edited = structuredClone(baseSheets);
    edited[0].data[0][0] = {
      v: "browser",
      m: "browser",
      ct: { fa: "General", t: "s" },
    };
    const putRes = await api(host, `/api/artifacts/${id}/sheet`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sheets: edited,
        clientId: "client-1",
        baseVersion,
        baseSheets,
      }),
    });
    const put = (await putRes.json()) as any;
    expect(put.merged).toBe(true);
    const final = await apiJson(
      host,
      `/api/artifacts/${id}/sheet/read?format=json&sheet=m&range=A1:B1`,
    );
    expect(final.sheets[0].values).toEqual([["browser", "CLI"]]);

    const write = (range: string, value: string) =>
      apiJson(
        host,
        `/api/artifacts/${id}/sheet/write?range=${range}&format=json&sheet=m`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify([[value]]),
        },
      );
    const [w1, w2] = await Promise.all([
      write("A2", "one"),
      write("C2", "three"),
    ]);
    expect(w1.changed && w2.changed).toBe(true);
    const after = await apiJson(
      host,
      `/api/artifacts/${id}/sheet/read?format=json&sheet=m&range=A1:C2`,
    );
    expect(after.sheets[0].values).toEqual([
      ["browser", "CLI", null],
      ["one", null, "three"],
    ]);
  });

  test("preserves a remote formula edit when a stale client renames a sheet", async () => {
    const { host } = await setup();
    const created = await apiJson(
      host,
      "/api/sheets?title=RenameEdit&filename=main.csv",
      {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: "7\n",
      },
    );
    const id = created.id;
    const json = { "content-type": "application/json" };
    await apiJson(host, `/api/artifacts/${id}/sheet/ops`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ op: "add", name: "Other" }),
    });
    await apiJson(
      host,
      `/api/artifacts/${id}/sheet/write?range=A1&format=json&sheet=Other`,
      { method: "POST", headers: json, body: JSON.stringify([[7]]) },
    );
    await apiJson(
      host,
      `/api/artifacts/${id}/sheet/write?range=B1&format=json&sheet=main`,
      { method: "POST", headers: json, body: JSON.stringify([["=Other!A1"]]) },
    );
    const base = await apiJson(host, `/api/artifacts/${id}/sheet`);
    await apiJson(
      host,
      `/api/artifacts/${id}/sheet/write?range=B1&format=json&sheet=main`,
      {
        method: "POST",
        headers: json,
        body: JSON.stringify([["=Other!A1*2"]]),
      },
    );
    const incoming = structuredClone(base.sheets);
    incoming[1].name = "Raw Data";
    incoming[0].data[0][1] = { ...incoming[0].data[0][1], v: 99, m: "99" };
    incoming[0].data[0][2] = {
      v: "LOCAL",
      m: "LOCAL",
      ct: { fa: "General", t: "s" },
    };
    const put = await api(host, `/api/artifacts/${id}/sheet`, {
      method: "PUT",
      headers: json,
      body: JSON.stringify({
        sheets: incoming,
        clientId: "c-rename",
        baseVersion: base.version,
        baseSheets: base.sheets,
      }),
    });
    expect(put.status).toBe(200);
    const saved = await apiJson(host, `/api/artifacts/${id}/sheet`);
    expect(saved.sheets.map((sheet: any) => sheet.name)).toEqual([
      "main",
      "Raw Data",
    ]);
    expect(saved.sheets[0].data[0][1].f).toBe("='Raw Data'!A1*2");
    expect(saved.sheets[0].data[0][1].v).toBe(14);
    expect(saved.sheets[0].data[0][2].v).toBe("LOCAL");
  });

  test("keeps rewritten formulas when merging stale or pending renames", async () => {
    for (const mode of ["local", "remote"]) {
      const { host } = await setup();
      const created = await apiJson(
        host,
        "/api/sheets?title=RenMerge&filename=main.csv",
        {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: "7\n",
        },
      );
      const id = created.id;
      const json = { "content-type": "application/json" };
      await apiJson(host, `/api/artifacts/${id}/sheet/ops`, {
        method: "POST",
        headers: json,
        body: JSON.stringify({ op: "add", name: "Other" }),
      });
      await apiJson(
        host,
        `/api/artifacts/${id}/sheet/write?range=A1&format=json&sheet=Other`,
        {
          method: "POST",
          headers: json,
          body: JSON.stringify([[7]]),
        },
      );
      await apiJson(
        host,
        `/api/artifacts/${id}/sheet/write?range=B1&format=json&sheet=main`,
        {
          method: "POST",
          headers: json,
          body: JSON.stringify([["=Other!A1*2"]]),
        },
      );
      const old = await apiJson(host, `/api/artifacts/${id}/sheet`);
      await apiJson(host, `/api/artifacts/${id}/sheet/ops`, {
        method: "POST",
        headers: json,
        body: JSON.stringify({ op: "rename", name: "Other", to: "My New" }),
      });
      const incoming = structuredClone(old.sheets);
      if (mode === "local") incoming[1].name = "My New";
      incoming[0].data[0][1] = { ...incoming[0].data[0][1], v: 99, m: "99" };
      incoming[0].data[0][2] = {
        v: "NOTE",
        m: "NOTE",
        ct: { fa: "General", t: "s" },
      };
      const put = await api(host, `/api/artifacts/${id}/sheet`, {
        method: "PUT",
        headers: json,
        body: JSON.stringify({
          sheets: incoming,
          clientId: "c-stale",
          baseVersion: old.version,
          baseSheets: old.sheets,
        }),
      });
      expect(put.status).toBe(200);
      const saved = await apiJson(host, `/api/artifacts/${id}/sheet`);
      expect(saved.sheets.map((sheet: any) => sheet.name)).toEqual([
        "main",
        "My New",
      ]);
      expect(saved.sheets[0].data[0][1].f).toBe("='My New'!A1*2");
      expect(saved.sheets[0].data[0][1].v).toBe(14);
      expect(saved.sheets[0].data[0][2].v).toBe("NOTE");
    }
  });

  test("rewrites formula references resolved from a concurrent rename", async () => {
    const { host } = await setup();
    const created = await apiJson(
      host,
      "/api/sheets?title=RenameConflict&filename=main.csv",
      {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: "7\n",
      },
    );
    const id = created.id;
    const json = { "content-type": "application/json" };
    await apiJson(host, `/api/artifacts/${id}/sheet/ops`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ op: "add", name: "Other" }),
    });
    await apiJson(
      host,
      `/api/artifacts/${id}/sheet/write?range=A1&format=json&sheet=Other`,
      { method: "POST", headers: json, body: JSON.stringify([[7]]) },
    );
    await apiJson(
      host,
      `/api/artifacts/${id}/sheet/write?range=B1&format=json&sheet=main`,
      {
        method: "POST",
        headers: json,
        body: JSON.stringify([["=Other!A1*2"]]),
      },
    );
    const base = await apiJson(host, `/api/artifacts/${id}/sheet`);
    await apiJson(host, `/api/artifacts/${id}/sheet/ops`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ op: "rename", name: "Other", to: "Remote" }),
    });
    const incoming = structuredClone(base.sheets);
    incoming[1].name = "Local";
    const put = await api(host, `/api/artifacts/${id}/sheet`, {
      method: "PUT",
      headers: json,
      body: JSON.stringify({
        sheets: incoming,
        clientId: "c-conflict",
        baseVersion: base.version,
        baseSheets: base.sheets,
      }),
    });
    expect(put.status).toBe(200);
    const saved = await apiJson(host, `/api/artifacts/${id}/sheet`);
    expect(saved.sheets.map((sheet: any) => sheet.name)).toEqual([
      "main",
      "Local",
    ]);
    expect(saved.sheets[0].data[0][1].f).toBe("=Local!A1*2");
    expect(saved.sheets[0].data[0][1].v).toBe(14);
  });

  test("rewrites cross-sheet formulas when the browser renames a sheet", async () => {
    const { host } = await setup();
    const created = await apiJson(
      host,
      "/api/sheets?title=Ren&filename=s.csv",
      {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: "x\n1\n",
      },
    );
    const id = created.id;
    const loaded = await apiJson(host, `/api/artifacts/${id}/sheet`);
    const sheets = structuredClone(loaded.sheets);
    sheets[0].name = "Main";
    sheets[0].data[0][1] = { f: "=Other!A1*2" };
    sheets.push({
      id: "s_other",
      name: "Other",
      order: 1,
      data: [[{ v: 7, m: "7", ct: { fa: "General", t: "n" } }]],
      config: {},
    });
    const first = await api(host, `/api/artifacts/${id}/sheet`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sheets, clientId: "c1" }),
    });
    expect(first.status).toBe(200);
    let current = await apiJson(host, `/api/artifacts/${id}/sheet`);
    expect(current.sheets[0].data[0][1].v).toBe(14);

    const renamed = structuredClone(current.sheets);
    renamed[1].name = "Raw Data";
    const second = await api(host, `/api/artifacts/${id}/sheet`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sheets: renamed,
        clientId: "c1",
        baseVersion: current.version,
        baseSheets: current.sheets,
      }),
    });
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as any;
    expect(secondBody.rewritten).toBe(true);
    expect(secondBody.sheets[0].data[0][1].f).toBe("='Raw Data'!A1*2");
    current = await apiJson(host, `/api/artifacts/${id}/sheet`);
    expect(current.sheets[0].data[0][1].f).toBe("='Raw Data'!A1*2");
    expect(current.sheets[0].data[0][1].v).toBe(14);
  });
});

describe("artifact CLI", () => {
  async function cli(
    host: HostServer,
    dir: string,
    args: string[],
    opts: { stdin?: string; cwd?: string } = {},
  ) {
    return run(process.execPath, [...BUN_FLAGS, CLI, ...args], {
      cwd: opts.cwd ?? ROOT,
      env: { ARTIFACT_HOST_URL: host.url, ARTIFACT_DATA_DIR: dir },
      stdin: opts.stdin,
    });
  }

  test("publishes, updates, pulls, handles data, sheets and failures", async () => {
    const { host, dir } = await setup();
    const project = join(dir, "project");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "index.html"), "<!doctype html><h1>CLI</h1>");
    writeFileSync(join(project, "style.css"), "h1 { color: red; }");

    const published = await cli(host, dir, [
      "publish",
      project,
      "--title",
      "CLI mock",
      "--json",
    ]);
    expect(published.code).toBe(0);
    const info = JSON.parse(published.stdout.trim());
    expect(info.url).toBe(`https://artifacts.test/a/${info.id}/`);
    expect(info.title).toBe("CLI mock");

    const plain = await cli(host, dir, [
      "publish",
      join(project, "index.html"),
      "--title",
      "Single",
      "--json",
    ]);
    expect(plain.code).toBe(0);
    expect(JSON.parse(plain.stdout).url).toMatch(
      /^https:\/\/artifacts\.test\/a\/art_/,
    );

    const list = await cli(host, dir, ["list", "--json"]);
    expect(JSON.parse(list.stdout)).toHaveLength(2);

    const set = await cli(host, dir, [
      "data",
      "set",
      info.id,
      "feedback",
      JSON.stringify({ ok: true }),
    ]);
    expect(set.code).toBe(0);
    const get = await cli(host, dir, ["data", "get", info.id, "feedback"]);
    expect(JSON.parse(get.stdout)).toEqual({ ok: true });
    const stdinSet = await cli(host, dir, ["data", "set", info.id, "other"], {
      stdin: "[1,2]",
    });
    expect(stdinSet.code).toBe(0);
    const all = await cli(host, dir, ["data", "get", info.id]);
    expect(JSON.parse(all.stdout)).toEqual({
      feedback: { ok: true },
      other: [1, 2],
    });
    const missing = await cli(host, dir, ["data", "get", info.id, "missing"]);
    expect(missing.code).toBe(1);

    const pulled = join(dir, "pulled");
    const pull = await cli(host, dir, ["pull", info.url, pulled]);
    expect(pull.code).toBe(0);
    expect(readFileSync(join(pulled, "index.html"), "utf8")).toContain("CLI");
    expect(readFileSync(join(pulled, "style.css"), "utf8")).toContain("red");

    writeFileSync(
      join(project, "index.html"),
      "<!doctype html><h1>CLI v2</h1>",
    );
    const update = await cli(host, dir, [
      "update",
      info.id,
      project,
      "--title",
      "CLI v2",
    ]);
    expect(update.code).toBe(0);
    expect(update.stdout.trim()).toBe(info.url);
    const afterUpdate = await cli(host, dir, [
      "data",
      "get",
      info.id,
      "feedback",
    ]);
    expect(JSON.parse(afterUpdate.stdout)).toEqual({ ok: true });

    // Bad publish fails and creates nothing.
    const empty = join(dir, "empty");
    mkdirSync(empty);
    const bad = await cli(host, dir, ["publish", empty, "--title", "Nope"]);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("index.html");

    const csvPath = join(dir, "rows.csv");
    writeFileSync(csvPath, "item,qty\napple,2\norange,3\n");
    const sheet = await cli(host, dir, [
      "sheet",
      "create",
      csvPath,
      "--title",
      "Stock",
      "--json",
    ]);
    expect(sheet.code).toBe(0);
    const sheetInfo = JSON.parse(sheet.stdout.trim());
    expect(sheetInfo.kind).toBe("sheet");

    const read = await cli(host, dir, [
      "sheet",
      "read",
      sheetInfo.id,
      "--range",
      "A1:B3",
      "--format",
      "csv",
    ]);
    expect(read.stdout).toBe("item,qty\napple,2\norange,3\n");

    const write = await cli(
      host,
      dir,
      [
        "sheet",
        "write",
        sheetInfo.id,
        "--range",
        "C1",
        "--format",
        "json",
        "-",
      ],
      { stdin: '[["=SUM(B2:B3)"]]' },
    );
    expect(write.code).toBe(0);
    const readValues = await cli(host, dir, [
      "sheet",
      "read",
      sheetInfo.id,
      "--range",
      "C1",
      "--values",
    ]);
    expect(JSON.parse(readValues.stdout).sheets[0].values).toEqual([[5]]);

    const xlsxPath = join(dir, "out.xlsx");
    const exported = await cli(host, dir, [
      "sheet",
      "export",
      sheetInfo.id,
      xlsxPath,
    ]);
    expect(exported.code).toBe(0);
    expect(readFileSync(xlsxPath).subarray(0, 2).toString()).toBe("PK");

    const imported = await cli(host, dir, [
      "sheet",
      "import",
      sheetInfo.id,
      xlsxPath,
    ]);
    expect(imported.code).toBe(0);

    const badPull = await cli(host, dir, [
      "pull",
      sheetInfo.id,
      join(dir, "pulled-sheet"),
    ]);
    expect(badPull.code).toBe(1);
    expect(badPull.stderr).toContain("not a html artifact");

    const badAdd = await cli(host, dir, [
      "sheet",
      "add",
      sheetInfo.id,
      "--name",
      "a/b",
    ]);
    expect(badAdd.code).toBe(1);
    expect(badAdd.stderr).toContain("invalid characters");

    const add = await cli(host, dir, [
      "sheet",
      "add",
      sheetInfo.id,
      "--name",
      "  Extra  ",
    ]);
    expect(add.code).toBe(0);
    expect(add.stdout).toContain("Added sheet Extra");
    const rename = await cli(host, dir, [
      "sheet",
      "rename",
      sheetInfo.id,
      "Extra",
      "Renamed",
    ]);
    expect(rename.code).toBe(0);

    const duplicate = await cli(host, dir, [
      "sheet",
      "duplicate",
      sheetInfo.id,
      "Renamed",
    ]);
    expect(duplicate.code).toBe(0);
    expect(duplicate.stdout).toContain("Duplicated sheet Renamed (copy)");

    const del = await cli(host, dir, ["delete", sheetInfo.id]);
    expect(del.code).toBe(0);
    const afterDelete = await cli(host, dir, ["delete", sheetInfo.id]);
    expect(afterDelete.code).toBe(1);
  });
});
