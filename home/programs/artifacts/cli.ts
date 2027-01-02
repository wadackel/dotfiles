#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { text as readStdin } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { defaultDataDir, defaultHostUrl, tokenFile } from "./config.ts";

const USAGE = `Usage: artifact <command> [options]

HTML artifacts
  artifact publish <dir|file.html> --title <title> [--json]
  artifact update <id|url> <dir|file.html> [--title <title>] [--json]
  artifact pull <id|url> <dir>
  artifact list [--json]
  artifact delete <id|url>

Page data
  artifact data get <id> [key]
  artifact data set <id> <key> <json|->   (reads JSON from stdin when omitted or -)
  artifact data delete <id> <key>
  artifact data clear <id>

Sheets
  artifact sheet create <file.csv|.tsv|.xlsx|.json> --title <title> [--name <sheet>] [--json]
  artifact sheet read <id> [--sheet <name>] [--range A1:B10] [--values] [--format json|csv|tsv]
  artifact sheet write <id> --range A1 [--sheet <name>] [--format json|csv|tsv] <file|->
  artifact sheet export <id> <file.xlsx|.csv|.tsv> [--sheet <name>] [--format xlsx|csv|tsv]
  artifact sheet import <id> <file.xlsx|.csv|.tsv> [--sheet <name>]
  artifact sheet add <id> --name <name>
  artifact sheet rename <id> <from> <to>
  artifact sheet remove <id> <name>
  artifact sheet duplicate <id> <name> [--as <new-name>]
`;

function fail(message: string): never {
  throw new Error(message);
}

function refToId(ref: string): string {
  if (/^art_[A-Za-z0-9_-]+$/.test(ref)) return ref;
  try {
    const url = new URL(ref, "http://localhost");
    const parts = url.pathname.split("/").filter(Boolean);
    const index = parts.indexOf("a");
    if (index >= 0 && parts[index + 1]) {
      return decodeURIComponent(parts[index + 1]!);
    }
  } catch {
    // Fall through to the error below.
  }
  fail(`Invalid artifact reference: ${ref}`);
}

function readToken(): string {
  const file = tokenFile(defaultDataDir());
  if (!existsSync(file)) {
    fail(
      `Artifact host is not initialized (missing ${file}). Start the host first.`,
    );
  }
  const token = readFileSync(file, "utf8").trim();
  if (!token) fail("Artifact host token is empty");
  return token;
}

function apiUrl(
  path: string,
  query?: Record<string, string | undefined>,
): string {
  const url = new URL(path, `${defaultHostUrl()}/`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, value);
    }
  }
  return url.href;
}

async function call(
  method: string,
  path: string,
  options: {
    query?: Record<string, string | undefined>;
    json?: unknown;
    body?: Uint8Array | string;
  } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${readToken()}`,
  };
  let body: string | Uint8Array | undefined;
  if (options.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.json);
  } else if (options.body !== undefined) {
    body = options.body;
    headers["content-type"] = "application/octet-stream";
  }
  try {
    return await fetch(apiUrl(path, options.query), {
      method,
      headers,
      body: body as any,
    });
  } catch (error) {
    fail(
      `Cannot reach artifact host at ${defaultHostUrl()} (${
        (error as Error).message
      }). Is the host running?`,
    );
  }
}

async function responseError(res: Response): Promise<never> {
  const text = await res.text();
  let message = text || `Request failed with status ${res.status}`;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.error === "string") message = parsed.error;
  } catch {
    // Keep the raw body.
  }
  fail(message);
}

async function callJson<T = any>(
  method: string,
  path: string,
  options: {
    query?: Record<string, string | undefined>;
    json?: unknown;
    body?: Uint8Array | string;
  } = {},
): Promise<T> {
  const res = await call(method, path, options);
  if (!res.ok) await responseError(res);
  return (await res.json()) as T;
}

function printResult(
  value: { id: string; title: string; kind?: string; url: string },
  asJson: boolean,
): void {
  if (asJson) {
    console.log(JSON.stringify(value));
  } else {
    console.log(value.url);
  }
  if (value && "warnings" in value) {
    const warnings = (value as { warnings?: unknown }).warnings;
    if (Array.isArray(warnings)) {
      for (const warning of warnings) console.error(`warning: ${warning}`);
    }
  }
}

function collectFiles(target: string): { path: string; data: string }[] {
  const resolved = resolve(target);
  if (!existsSync(resolved)) fail(`Path not found: ${target}`);
  const stat = statSync(resolved);
  if (stat.isFile()) {
    if (!/\.html?$/i.test(resolved)) {
      fail("A single-file publish must be an HTML file");
    }
    return [{
      path: "index.html",
      data: readFileSync(resolved).toString("base64"),
    }];
  }
  if (!stat.isDirectory()) fail(`Not a file or directory: ${target}`);
  const files: { path: string; data: string }[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile()) {
        files.push({ path: rel, data: readFileSync(full).toString("base64") });
      }
    }
  };
  walk(resolved, "");
  if (!files.some((file) => file.path === "index.html")) {
    fail("The directory must contain index.html at its root");
  }
  return files;
}

async function readStdinText(): Promise<string> {
  return await readStdin(process.stdin);
}

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  if (
    !command || command === "--help" || command === "-h" || command === "help"
  ) {
    process.stdout.write(USAGE);
    return;
  }

  if (command === "publish") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        title: { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
    if (positionals.length !== 1) fail("publish expects <dir|file.html>");
    if (!values.title) fail("--title is required");
    const files = collectFiles(positionals[0]!);
    const meta = await callJson("POST", "/api/artifacts", {
      json: { title: values.title, files },
    });
    printResult(meta, values.json);
    return;
  }

  if (command === "update") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        title: { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
    if (positionals.length !== 2) {
      fail("update expects <id|url> <dir|file.html>");
    }
    const id = refToId(positionals[0]!);
    const files = collectFiles(positionals[1]!);
    const meta = await callJson(
      "PATCH",
      `/api/artifacts/${encodeURIComponent(id)}`,
      {
        json: { title: values.title, files },
      },
    );
    printResult(meta, values.json);
    return;
  }

  if (command === "pull") {
    if (rest.length !== 2) fail("pull expects <id|url> <dir>");
    const id = refToId(rest[0]!);
    const outDir = resolve(rest[1]!);
    const payload = await callJson<{ files: { path: string; data: string }[] }>(
      "GET",
      `/api/artifacts/${encodeURIComponent(id)}/files`,
    );
    mkdirSync(outDir, { recursive: true });
    for (const file of payload.files) {
      const target = join(outDir, ...file.path.split("/"));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, Buffer.from(file.data, "base64"));
    }
    console.log(`Pulled ${payload.files.length} files to ${outDir}`);
    return;
  }

  if (command === "list") {
    const { values } = parseArgs({
      args: rest,
      options: { json: { type: "boolean", default: false } },
    });
    const list = await callJson<any[]>("GET", "/api/artifacts");
    if (values.json) {
      console.log(JSON.stringify(list, null, 2));
    } else if (list.length === 0) {
      console.log("No artifacts.");
    } else {
      for (const item of list) {
        console.log(
          `${item.id}\t${item.kind}\t${
            new Date(item.updatedAt).toISOString()
          }\t${item.title}`,
        );
      }
    }
    return;
  }

  if (command === "delete") {
    if (rest.length !== 1) fail("delete expects <id|url>");
    const id = refToId(rest[0]!);
    const res = await call(
      "DELETE",
      `/api/artifacts/${encodeURIComponent(id)}`,
    );
    if (!res.ok) await responseError(res);
    console.log(`Deleted ${id}`);
    return;
  }

  if (command === "data") {
    const [verb, ...args] = rest;
    if (verb === "get") {
      if (args.length < 1 || args.length > 2) {
        fail("data get expects <id> [key]");
      }
      const id = refToId(args[0]!);
      if (args[1] === undefined) {
        const res = await call(
          "GET",
          `/api/artifacts/${encodeURIComponent(id)}/data`,
        );
        if (!res.ok) await responseError(res);
        console.log(await res.text());
        return;
      }
      const res = await call(
        "GET",
        `/api/artifacts/${encodeURIComponent(id)}/data/item`,
        { query: { key: args[1]! } },
      );
      if (!res.ok) await responseError(res);
      console.log(await res.text());
      return;
    }
    if (verb === "set") {
      if (args.length < 2 || args.length > 3) {
        fail("data set expects <id> <key> [json]");
      }
      const id = refToId(args[0]!);
      const key = args[1]!;
      let raw = args[2];
      if (raw === undefined || raw === "-") raw = await readStdinText();
      let value: unknown;
      try {
        value = JSON.parse(raw);
      } catch (error) {
        fail(`Invalid JSON value: ${(error as Error).message}`);
      }
      await callJson(
        "PUT",
        `/api/artifacts/${encodeURIComponent(id)}/data/item`,
        {
          query: { key },
          json: { value },
        },
      );
      console.log(`Saved ${key}`);
      return;
    }
    if (verb === "delete") {
      if (args.length !== 2) fail("data delete expects <id> <key>");
      const id = refToId(args[0]!);
      const res = await call(
        "DELETE",
        `/api/artifacts/${encodeURIComponent(id)}/data/item`,
        { query: { key: args[1]! } },
      );
      if (!res.ok) await responseError(res);
      console.log(`Deleted ${args[1]}`);
      return;
    }
    if (verb === "clear") {
      if (args.length !== 1) fail("data clear expects <id>");
      const id = refToId(args[0]!);
      const res = await call(
        "DELETE",
        `/api/artifacts/${encodeURIComponent(id)}/data`,
      );
      if (!res.ok) await responseError(res);
      console.log("Cleared data");
      return;
    }
    fail("Unknown data command. Use get, set, delete or clear.");
  }

  if (command === "sheet") {
    const [verb, ...args] = rest;
    if (verb === "create") {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: {
          title: { type: "string" },
          name: { type: "string" },
          json: { type: "boolean", default: false },
        },
      });
      if (positionals.length !== 1) fail("sheet create expects <file>");
      if (!values.title) fail("--title is required");
      const file = positionals[0]!;
      const bytes = readFileSync(file);
      const meta = await callJson("POST", "/api/sheets", {
        query: {
          title: values.title,
          filename: basename(file),
          name: values.name,
        },
        body: bytes,
      });
      printResult(meta, values.json);
      return;
    }
    if (verb === "read") {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: {
          sheet: { type: "string" },
          range: { type: "string" },
          values: { type: "boolean", default: false },
          format: { type: "string" },
        },
      });
      if (positionals.length !== 1) fail("sheet read expects <id>");
      const id = refToId(positionals[0]!);
      const format = values.format ?? "json";
      if (!["json", "csv", "tsv"].includes(format)) {
        fail("--format must be json, csv or tsv");
      }
      const res = await call(
        "GET",
        `/api/artifacts/${encodeURIComponent(id)}/sheet/read`,
        {
          query: {
            sheet: values.sheet,
            range: values.range,
            values: values.values ? "1" : undefined,
            format,
          },
        },
      );
      if (!res.ok) await responseError(res);
      const body = await res.text();
      process.stdout.write(body.endsWith("\n") ? body : `${body}\n`);
      return;
    }
    if (verb === "write") {
      const options: { range?: string; sheet?: string; format?: string } = {};
      const positionals: string[] = [];
      for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        if (arg === "--range" || arg === "--sheet" || arg === "--format") {
          const value = args[++i];
          if (value === undefined) fail(`${arg} requires a value`);
          if (arg === "--range") options.range = value;
          else if (arg === "--sheet") options.sheet = value;
          else options.format = value;
        } else if (arg.startsWith("--range=")) {
          options.range = arg.slice("--range=".length);
        } else if (arg.startsWith("--sheet=")) {
          options.sheet = arg.slice("--sheet=".length);
        } else if (arg.startsWith("--format=")) {
          options.format = arg.slice("--format=".length);
        } else if (arg === "-" || !arg.startsWith("--")) {
          positionals.push(arg);
        } else {
          fail(`Unknown option: ${arg}`);
        }
      }
      if (positionals.length !== 2) fail("sheet write expects <id> <file|->");
      if (!options.range) fail("--range is required");
      const [ref, input] = positionals as [string, string];
      const id = refToId(ref);
      const format = options.format ??
        (input === "-" ? "json" : extname(input).slice(1).toLowerCase());
      if (!["json", "csv", "tsv"].includes(format)) {
        fail("--format must be json, csv or tsv");
      }
      const content = input === "-"
        ? await readStdinText()
        : readFileSync(resolve(input), "utf8");
      const res = await call(
        "POST",
        `/api/artifacts/${encodeURIComponent(id)}/sheet/write`,
        {
          query: { range: options.range, format, sheet: options.sheet },
          body: content,
        },
      );
      if (!res.ok) await responseError(res);
      const result = (await res.json()) as {
        version: number;
        changed: boolean;
      };
      console.log(`Updated sheet (version ${result.version})`);
      return;
    }
    if (verb === "export") {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: {
          sheet: { type: "string" },
          format: { type: "string" },
        },
      });
      if (positionals.length !== 2) fail("sheet export expects <id> <file>");
      const id = refToId(positionals[0]!);
      const out = resolve(positionals[1]!);
      const format = values.format ?? extname(out).slice(1).toLowerCase();
      if (!["xlsx", "csv", "tsv"].includes(format)) {
        fail("--format must be xlsx, csv or tsv");
      }
      const res = await call(
        "GET",
        `/api/artifacts/${encodeURIComponent(id)}/sheet/export`,
        {
          query: { format, sheet: values.sheet },
        },
      );
      if (!res.ok) await responseError(res);
      const bytes = new Uint8Array(await res.arrayBuffer());
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, bytes);
      console.log(out);
      return;
    }
    if (verb === "import") {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { sheet: { type: "string" } },
      });
      if (positionals.length !== 2) fail("sheet import expects <id> <file>");
      const id = refToId(positionals[0]!);
      const file = resolve(positionals[1]!);
      const bytes = readFileSync(file);
      const result = await callJson(
        "POST",
        `/api/artifacts/${encodeURIComponent(id)}/sheet/import`,
        {
          query: { filename: basename(file), sheet: values.sheet },
          body: bytes,
        },
      );
      for (const warning of result.warnings ?? []) {
        console.error(`warning: ${warning}`);
      }
      console.log(`Imported ${file} (version ${result.version})`);
      return;
    }
    if (verb === "add") {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { name: { type: "string" } },
      });
      if (positionals.length !== 1) {
        fail("sheet add expects <id> --name <name>");
      }
      if (!values.name) fail("--name is required");
      const id = refToId(positionals[0]!);
      const result = await callJson(
        "POST",
        `/api/artifacts/${encodeURIComponent(id)}/sheet/ops`,
        {
          json: { op: "add", name: values.name },
        },
      );
      console.log(
        `Added sheet ${
          result.name ?? values.name.trim()
        } (version ${result.version})`,
      );
      return;
    }
    if (verb === "rename") {
      if (args.length !== 3) fail("sheet rename expects <id> <from> <to>");
      const id = refToId(args[0]!);
      const result = await callJson(
        "POST",
        `/api/artifacts/${encodeURIComponent(id)}/sheet/ops`,
        {
          json: { op: "rename", name: args[1]!, to: args[2]! },
        },
      );
      console.log(`Renamed sheet (version ${result.version})`);
      return;
    }
    if (verb === "remove") {
      if (args.length !== 2) fail("sheet remove expects <id> <name>");
      const id = refToId(args[0]!);
      const result = await callJson(
        "POST",
        `/api/artifacts/${encodeURIComponent(id)}/sheet/ops`,
        {
          json: { op: "remove", name: args[1]! },
        },
      );
      console.log(`Removed sheet (version ${result.version})`);
      return;
    }
    if (verb === "duplicate") {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { as: { type: "string" } },
      });
      if (positionals.length !== 2) {
        fail("sheet duplicate expects <id> <name> --as <new-name>");
      }
      const id = refToId(positionals[0]!);
      const result = await callJson(
        "POST",
        `/api/artifacts/${encodeURIComponent(id)}/sheet/ops`,
        {
          json: { op: "duplicate", name: positionals[1]!, as: values.as },
        },
      );
      console.log(
        `Duplicated sheet ${
          result.name ?? positionals[1]
        } (version ${result.version})`,
      );
      return;
    }
    fail(
      "Unknown sheet command. Use create, read, write, export, import, add, rename, remove or duplicate.",
    );
  }

  fail(`Unknown command: ${command}`);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(`artifact: ${(error as Error).message}`);
  process.exit(1);
}
