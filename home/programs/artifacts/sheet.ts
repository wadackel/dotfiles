// Sheet workbook helpers built on the FortuneSheet data model. The browser uses
// @fortune-sheet/react for editing; the host uses the same core engine
// headlessly for formula recalculation and xlsx import/export.

import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import * as core from "@fortune-sheet/core";
import JSZip from "jszip";

export class SheetError extends Error {}

const require = createRequire(import.meta.url);
const { FortuneFile } = require(
  "@corbe30/fortune-excel/dist/ToFortuneSheet/FortuneFile.js",
);
const { exportSheetExcel } = require(
  "@corbe30/fortune-excel/dist/ToExcel/ExcelFile.js",
);

export type Cell = Record<string, any>;
export type SheetMatrix = (Cell | null)[][];
export interface Sheet {
  id: string;
  name: string;
  order: number;
  data: SheetMatrix;
  config: Record<string, any>;
  [key: string]: any;
}

export const DEFAULT_ROWS = 84;
export const DEFAULT_COLS = 60;
export const MAX_SHEET_ROWS = 5000;
export const MAX_SHEET_COLS = 256;
export const MAX_SHEET_COUNT = 50;
export const MAX_TOTAL_CELLS = 4_000_000;
const MAX_XLSX_ENTRIES = 4096;
const MAX_XLSX_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_XLSX_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_SHEET_NAME = 31;
const EPHEMERAL_KEYS = new Set([
  "status",
  "loginStatus",
  "luckysheet_select_save",
  "luckysheet_selection_range",
  "zoomRatio",
  "scrollLeft",
  "scrollTop",
]);

function randomSuffix(): string {
  return randomBytes(4).toString("hex");
}

export function sheetId(): string {
  return `s_${randomSuffix()}`;
}

export function parseDelimited(input: string, delimiter: string): string[][] {
  const text = input.replace(/^\uFEFF/, "");
  if (text === "") return [];
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let i = 0;
  const pushField = () => {
    row.push(field);
    field = "";
  };
  const pushRow = () => {
    pushField();
    rows.push(row);
    row = [];
  };
  while (i < text.length) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (ch === delimiter) {
      pushField();
      i += 1;
      continue;
    }
    if (ch === "\r") {
      if (text[i + 1] === "\n") i += 1;
      pushRow();
      i += 1;
      continue;
    }
    if (ch === "\n") {
      pushRow();
      i += 1;
      continue;
    }
    field += ch;
    i += 1;
  }
  if (field.length > 0 || row.length > 0) pushRow();
  return rows;
}

export function encodeDelimited(rows: unknown[][], delimiter: string): string {
  return rows
    .map((row) =>
      row
        .map((value) => {
          const text = cellText(value);
          if (text.includes(delimiter) || /["\r\n]/.test(text)) {
            return `"${text.replaceAll('"', '""')}"`;
          }
          return text;
        })
        .join(delimiter)
    )
    .join("\n") + "\n";
}

function inlineString(cell: Cell): string | undefined {
  const ct = cell.ct;
  if (!ct || typeof ct !== "object" || ct.s === undefined) return undefined;
  if (ct.t !== undefined && ct.t !== "inlineStr" && ct.t !== "s") {
    return undefined;
  }
  if (typeof ct.s === "string") return ct.s;
  if (Array.isArray(ct.s)) {
    return ct.s
      .map((
        part: any,
      ) => (typeof part === "string"
        ? part
        : typeof part?.v === "string"
        ? part.v
        : "")
      )
      .join("");
  }
  return undefined;
}

function cellValue(cell: Cell | null): unknown {
  if (!cell) return null;
  const inline = inlineString(cell);
  if (
    (cell.v === undefined || cell.v === null || cell.v === "") &&
    inline !== undefined
  ) return inline;
  if (cell.ct?.t === "n" && typeof cell.v === "string") {
    const n = Number(cell.v);
    if (Number.isFinite(n)) return n;
  }
  if (cell.v === undefined) return inline ?? null;
  return cell.v;
}

function cellDisplay(cell: Cell | null): string {
  if (!cell) return "";
  if (cell.m !== undefined && cell.m !== null) return cellText(cell.m);
  const value = cellValue(cell);
  if (value !== null) return cellText(value);
  const inline = inlineString(cell);
  return inline ?? "";
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value);
}

/** CSV/TSV files carry strings; numbers in canonical form become numbers. */
export function coerceDelimitedValue(raw: string): string | number | null {
  if (raw === "") return null;
  if (raw.startsWith("=")) return raw;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw)) {
    return Number(raw);
  }
  return raw;
}

function numericFormat(value: number): string {
  return String(value);
}

export function makeCell(value: unknown): Cell | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new SheetError(`Invalid number: ${value}`);
    }
    return { v: value, m: numericFormat(value), ct: { fa: "General", t: "n" } };
  }
  if (typeof value === "boolean") {
    return {
      v: value,
      m: value ? "TRUE" : "FALSE",
      ct: { fa: "General", t: "b" },
    };
  }
  if (typeof value === "string") {
    if (value.startsWith("=")) return { f: value };
    return { v: value, m: value, ct: { fa: "General", t: "s" } };
  }
  throw new SheetError(`Unsupported cell value: ${JSON.stringify(value)}`);
}

function validateRows(input: unknown): unknown[][] {
  if (!Array.isArray(input)) {
    throw new SheetError("Sheet input must be a two-dimensional array");
  }
  if (input.length > MAX_SHEET_ROWS) {
    throw new SheetError(`Sheet exceeds ${MAX_SHEET_ROWS} rows`);
  }
  const rows: unknown[][] = [];
  for (const row of input) {
    if (!Array.isArray(row)) {
      throw new SheetError("Sheet input must be a two-dimensional array");
    }
    if (row.length > MAX_SHEET_COLS) {
      throw new SheetError(`Sheet exceeds ${MAX_SHEET_COLS} columns`);
    }
    rows.push(row.map((cell) => validateCellInput(cell)));
  }
  return rows;
}

function validateCellInput(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (
    typeof value === "string" || typeof value === "number" ||
    typeof value === "boolean"
  ) {
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new SheetError(`Invalid number: ${value}`);
    }
    return value;
  }
  throw new SheetError(`Unsupported cell value: ${JSON.stringify(value)}`);
}

export function parseInputRows(
  input: string,
  format: "json" | "csv" | "tsv",
): unknown[][] {
  if (format === "json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(input);
    } catch (error) {
      throw new SheetError(
        `Invalid JSON sheet input: ${(error as Error).message}`,
      );
    }
    return validateRows(parsed);
  }
  const delimiter = format === "csv" ? "," : "\t";
  const parsed = parseDelimited(input, delimiter);
  if (parsed.length > MAX_SHEET_ROWS) {
    throw new SheetError(`Sheet exceeds ${MAX_SHEET_ROWS} rows`);
  }
  return parsed.map((row) => {
    if (row.length > MAX_SHEET_COLS) {
      throw new SheetError(`Sheet exceeds ${MAX_SHEET_COLS} columns`);
    }
    return row.map(coerceDelimitedValue);
  });
}

function matrixFromRows(
  rows: unknown[][],
  baseRows = 0,
  baseCols = 0,
): SheetMatrix {
  if (rows.length > MAX_SHEET_ROWS) {
    throw new SheetError(`Sheet exceeds ${MAX_SHEET_ROWS} rows`);
  }
  const rowCount = Math.min(
    MAX_SHEET_ROWS,
    Math.max(DEFAULT_ROWS, baseRows, rows.length + 15),
  );
  const colCount = Math.min(
    MAX_SHEET_COLS,
    Math.max(
      DEFAULT_COLS,
      baseCols,
      ...rows.map((row) => row.length + 5),
    ),
  );
  if (
    colCount > MAX_SHEET_COLS || rows.some((row) => row.length > MAX_SHEET_COLS)
  ) {
    throw new SheetError(`Sheet exceeds ${MAX_SHEET_COLS} columns`);
  }
  const data: SheetMatrix = Array.from(
    { length: rowCount },
    () => Array.from({ length: colCount }, () => null),
  );
  rows.forEach((row, r) => {
    row.forEach((value, c) => {
      data[r]![c] = makeCell(value);
    });
  });
  return data;
}

function normalizeMatrix(input: unknown): SheetMatrix {
  if (!Array.isArray(input)) return matrixFromRows([]);
  if (input.length > MAX_SHEET_ROWS) {
    throw new SheetError(`Sheet exceeds ${MAX_SHEET_ROWS} rows`);
  }
  const rows: (Cell | null)[][] = [];
  let maxCols = DEFAULT_COLS;
  for (const row of input) {
    if (!Array.isArray(row)) {
      throw new SheetError("Sheet data must be a two-dimensional array");
    }
    if (row.length > MAX_SHEET_COLS) {
      throw new SheetError(`Sheet exceeds ${MAX_SHEET_COLS} columns`);
    }
    const cleaned = row.map((cell) => {
      if (cell === null || cell === undefined) return null;
      if (typeof cell !== "object" || Array.isArray(cell)) {
        throw new SheetError("Sheet cells must be objects or null");
      }
      return structuredClone(cell) as Cell;
    });
    maxCols = Math.max(maxCols, cleaned.length);
    rows.push(cleaned);
  }
  const rowCount = Math.max(DEFAULT_ROWS, rows.length);
  const data: SheetMatrix = [];
  for (let r = 0; r < rowCount; r++) {
    const row = rows[r] ?? [];
    const padded: (Cell | null)[] = new Array(maxCols).fill(null);
    for (let c = 0; c < maxCols; c++) padded[c] = row[c] ?? null;
    data.push(padded);
  }
  return data;
}

function matrixFromCelldata(celldata: unknown): SheetMatrix {
  if (!Array.isArray(celldata)) return matrixFromRows([]);
  if (celldata.length > MAX_SHEET_ROWS * MAX_SHEET_COLS) {
    throw new SheetError("Workbook has too many cells");
  }
  let maxR = 0;
  let maxC = 0;
  for (const entry of celldata) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as { r?: unknown; c?: unknown };
    if (typeof item.r === "number") maxR = Math.max(maxR, item.r);
    if (typeof item.c === "number") maxC = Math.max(maxC, item.c);
  }
  if (maxR >= MAX_SHEET_ROWS || maxC >= MAX_SHEET_COLS) {
    throw new SheetError(
      `Sheet cell is outside the supported ${MAX_SHEET_ROWS} x ${MAX_SHEET_COLS} range`,
    );
  }
  const rows = Math.min(MAX_SHEET_ROWS, Math.max(DEFAULT_ROWS, maxR + 20));
  const cols = Math.min(MAX_SHEET_COLS, Math.max(DEFAULT_COLS, maxC + 10));
  const data: SheetMatrix = Array.from(
    { length: rows },
    () => Array.from({ length: cols }, () => null),
  );
  for (const entry of celldata) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as { r?: unknown; c?: unknown; v?: unknown };
    if (
      typeof item.r !== "number" ||
      typeof item.c !== "number" ||
      item.r < 0 ||
      item.c < 0 ||
      !Number.isInteger(item.r) ||
      !Number.isInteger(item.c)
    ) {
      continue;
    }
    if (item.v && typeof item.v === "object" && !Array.isArray(item.v)) {
      data[item.r]![item.c] = structuredClone(item.v) as Cell;
    }
  }
  return data;
}

function uniqueName(name: string, used: Set<string>): string {
  let base = name.trim() || "Sheet";
  base = base.replace(/[\\/?*[\]:]/g, "_").slice(0, MAX_SHEET_NAME) || "Sheet";
  let candidate = base;
  let n = 2;
  while (used.has(candidate.toLowerCase())) {
    const suffix = ` (${n})`;
    candidate = base.slice(0, MAX_SHEET_NAME - suffix.length) + suffix;
    n += 1;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

/** Sanitizes untrusted workbooks into the canonical stored shape. */
export function normalizeSheets(input: unknown): Sheet[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new SheetError("A workbook needs at least one sheet");
  }
  if (input.length > MAX_SHEET_COUNT) {
    throw new SheetError(`Workbook exceeds ${MAX_SHEET_COUNT} sheets`);
  }
  const usedNames = new Set<string>();
  const usedIds = new Set<string>();
  const sheets: Sheet[] = [];
  let totalCells = 0;
  input.forEach((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new SheetError("Sheet must be an object");
    }
    const source = raw as Record<string, any>;
    const data = source.data !== undefined
      ? normalizeMatrix(source.data)
      : matrixFromCelldata(source.celldata);
    totalCells += data.length * (data[0]?.length ?? 0);
    if (totalCells > MAX_TOTAL_CELLS) {
      throw new SheetError("Workbook is too large");
    }
    let id = typeof source.id === "string" && source.id.trim()
      ? source.id.trim()
      : sheetId();
    while (usedIds.has(id)) id = sheetId();
    usedIds.add(id);
    const rawName = typeof source.name === "string" && source.name.trim()
      ? source.name
      : `Sheet${index + 1}`;
    const name = uniqueName(rawName, usedNames);
    let order =
      typeof source.order === "number" && Number.isFinite(source.order)
        ? source.order
        : typeof source.order === "string" && source.order.trim() !== "" &&
            Number.isFinite(Number(source.order))
        ? Number(source.order)
        : index;
    if (!Number.isFinite(order)) order = index;
    const config = source.config && typeof source.config === "object" &&
        !Array.isArray(source.config)
      ? structuredClone(source.config)
      : {};
    const sheet: Sheet = { ...source, id, name, order, data, config };
    delete sheet.celldata;
    for (const key of EPHEMERAL_KEYS) delete sheet[key];
    sheets.push(sheet);
  });
  return sheets;
}

export function createWorkbookFromRows(
  rows: unknown[][],
  name = "Sheet1",
): Sheet[] {
  const clean = validateRows(rows);
  const sheets = normalizeSheets([{
    name,
    data: matrixFromRows(clean),
    config: {},
  }]);
  return recalculateSheets(sheets);
}

export function reconcileSheetOrder(sheets: Sheet[]): Sheet[] {
  const sorted = [...sheets].sort((a, b) => a.order - b.order);
  sorted.forEach((sheet, index) => {
    sheet.order = index;
  });
  return sorted;
}

export function recalculateSheets(sheets: Sheet[]): Sheet[] {
  const ctx = (core.defaultContext as any)() as any;
  ctx.luckysheetfile = sheets.map((sheet) => ({ ...sheet }));
  ctx.currentSheetId = ctx.luckysheetfile[0]?.id ?? "";
  for (const sheet of ctx.luckysheetfile) {
    if (!Array.isArray(sheet.data) || sheet.data.length === 0) continue;
    sheet.data.forEach((row: any[]) => {
      row.forEach((cell: any) => {
        if (cell && typeof cell === "object" && cell.f) {
          // Recalculation writes fresh cached values; stale ones can hide errors.
          delete cell.v;
          delete cell.m;
        }
      });
    });
  }
  const snapshot = () =>
    JSON.stringify(ctx.luckysheetfile.map((sheet: Sheet) => sheet.data));
  let last = "";
  for (let pass = 0; pass < 10; pass++) {
    try {
      for (const sheet of ctx.luckysheetfile) {
        if (!Array.isArray(sheet.data) || sheet.data.length === 0) continue;
        ctx.currentSheetId = sheet.id;
        (core.api as any).calculateFormula(ctx, sheet.id);
      }
    } catch (error) {
      // A malformed formula should not take down the whole host; keep what we have.
      console.warn("artifact host: formula recalculation failed", error);
      break;
    }
    const next = snapshot();
    if (next === last) break;
    last = next;
  }
  // Copy calculated matrices back (preserve other sheet fields).
  for (let i = 0; i < sheets.length; i++) {
    sheets[i]!.data = ctx.luckysheetfile[i]!.data as SheetMatrix;
  }
  return sheets;
}

export function parseA1(cell: string): { r: number; c: number } {
  const match = /^\$?([A-Za-z]+)\$?([1-9]\d*)$/.exec(cell.trim());
  if (!match) throw new SheetError(`Invalid cell reference: ${cell}`);
  let c = 0;
  for (const ch of match[1]!.toUpperCase()) {
    c = c * 26 + (ch.charCodeAt(0) - 64);
  }
  const r = Number(match[2]) - 1;
  const col = c - 1;
  if (r < 0 || r >= MAX_SHEET_ROWS || col < 0 || col >= MAX_SHEET_COLS) {
    throw new SheetError(
      `Cell is outside the supported ${MAX_SHEET_ROWS} x ${MAX_SHEET_COLS} range: ${cell}`,
    );
  }
  return { r, c: col };
}

export function columnName(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function formatA1(r: number, c: number): string {
  return `${columnName(c)}${r + 1}`;
}

export function parseRange(
  spec: string | undefined,
): { r0: number; c0: number; r1: number; c1: number } | undefined {
  if (!spec) return undefined;
  const parts = spec.split(":");
  if (parts.length > 2) throw new SheetError(`Invalid range: ${spec}`);
  const start = parseA1(parts[0]!);
  const end = parts[1] ? parseA1(parts[1]) : start;
  return {
    r0: Math.min(start.r, end.r),
    c0: Math.min(start.c, end.c),
    r1: Math.max(start.r, end.r),
    c1: Math.max(start.c, end.c),
  };
}

function findSheet(sheets: Sheet[], name?: string): Sheet {
  if (!name) return sheets[0]!;
  const found = sheets.find((sheet) => sheet.name === name);
  if (!found) throw new SheetError(`Sheet not found: ${name}`);
  return found;
}

function usedBounds(
  sheet: Sheet,
): { r0: number; c0: number; r1: number; c1: number } {
  let maxR = 0;
  let maxC = 0;
  let found = false;
  sheet.data.forEach((row, r) => {
    row.forEach((cell, c) => {
      if (cell) {
        found = true;
        maxR = Math.max(maxR, r);
        maxC = Math.max(maxC, c);
      }
    });
  });
  return found
    ? { r0: 0, c0: 0, r1: maxR, c1: maxC }
    : { r0: 0, c0: 0, r1: 0, c1: 0 };
}

export interface ReadSheetOptions {
  sheet?: string;
  range?: string;
  valuesOnly?: boolean;
  format: "json" | "csv" | "tsv";
}

export function readSheets(sheets: Sheet[], options: ReadSheetOptions): string {
  const rangeSpec = parseRange(options.range);
  if (options.format === "csv" || options.format === "tsv") {
    const sheet = findSheet(sheets, options.sheet);
    const bounds = rangeSpec ?? usedBounds(sheet);
    const rows: string[][] = [];
    for (let r = bounds.r0; r <= bounds.r1; r++) {
      const row: string[] = [];
      for (let c = bounds.c0; c <= bounds.c1; c++) {
        const cell = sheet.data[r]?.[c] ?? null;
        row.push(cellDisplay(cell));
      }
      rows.push(row);
    }
    return encodeDelimited(rows, options.format === "csv" ? "," : "\t");
  }
  const targets = options.sheet ? [findSheet(sheets, options.sheet)] : sheets;
  const out = targets.map((sheet) => {
    const bounds = rangeSpec ?? usedBounds(sheet);
    const values: unknown[][] = [];
    const formulas: (string | null)[][] = [];
    for (let r = bounds.r0; r <= bounds.r1; r++) {
      const valueRow: unknown[] = [];
      const formulaRow: (string | null)[] = [];
      for (let c = bounds.c0; c <= bounds.c1; c++) {
        const cell = sheet.data[r]?.[c] ?? null;
        valueRow.push(cellValue(cell));
        formulaRow.push(cell?.f ? String(cell.f) : null);
      }
      values.push(valueRow);
      formulas.push(formulaRow);
    }
    const range = `${formatA1(bounds.r0, bounds.c0)}:${
      formatA1(bounds.r1, bounds.c1)
    }`;
    return options.valuesOnly
      ? { name: sheet.name, range, values }
      : { name: sheet.name, range, values, formulas };
  });
  return JSON.stringify({ sheets: out }, null, 2);
}

export function writeSheetRange(
  sheets: Sheet[],
  options: { sheet?: string; range: string; rows: unknown[][] },
): Sheet[] {
  const sheet = findSheet(sheets, options.sheet);
  const topLeft = parseRange(options.range);
  if (!topLeft) throw new SheetError("A range is required");
  const rows = validateRows(options.rows);
  const needRows = topLeft.r0 + rows.length;
  const needCols = topLeft.c0 + Math.max(0, ...rows.map((row) => row.length));
  if (needRows > MAX_SHEET_ROWS) {
    throw new SheetError(`Sheet exceeds ${MAX_SHEET_ROWS} rows`);
  }
  if (needCols > MAX_SHEET_COLS) {
    throw new SheetError(`Sheet exceeds ${MAX_SHEET_COLS} columns`);
  }
  if (needRows > sheet.data.length) {
    const targetRows = Math.min(MAX_SHEET_ROWS, needRows + 15);
    for (let r = sheet.data.length; r < targetRows; r++) {
      sheet.data.push(
        new Array(sheet.data[0]?.length ?? DEFAULT_COLS).fill(null),
      );
    }
  }
  const width = Math.min(
    MAX_SHEET_COLS,
    Math.max(sheet.data[0]?.length ?? DEFAULT_COLS, needCols + 5),
  );
  for (const row of sheet.data) {
    while (row.length < width) row.push(null);
  }
  const startR = topLeft.r0;
  const startC = topLeft.c0;
  rows.forEach((row, r) => {
    row.forEach((value, c) => {
      const rr = startR + r;
      const cc = startC + c;
      sheet.data[rr]![cc] = makeCell(value);
    });
  });
  return recalculateSheets(sheets);
}

export function sheetSourceFormat(
  filename: string,
): "xlsx" | "csv" | "tsv" | "json" {
  const ext = filename.toLowerCase().split(".").pop() ?? "";
  if (ext === "xlsx") return "xlsx";
  if (ext === "csv") return "csv";
  if (ext === "tsv" || ext === "tab") return "tsv";
  if (ext === "json") return "json";
  throw new SheetError(`Unsupported sheet file type: ${filename}`);
}

export function defaultSheetNameFromFilename(filename: string): string {
  const base = filename.replace(/\.[^.]+$/, "").trim();
  return (base || "Sheet1").slice(0, MAX_SHEET_NAME);
}

function xlsxWarnings(files: Record<string, unknown>): string[] {
  const keys = Object.keys(files);
  const warnings: string[] = [];
  if (keys.some((key) => key.startsWith("xl/charts/"))) {
    warnings.push("Charts were not imported");
  }
  if (keys.some((key) => key.startsWith("xl/pivotTables/"))) {
    warnings.push("Pivot tables were not imported");
  }
  if (keys.some((key) => key.startsWith("xl/externalLinks/"))) {
    warnings.push("External links were not imported");
  }
  if (keys.some((key) => key.toLowerCase() === "xl/vbaproject.bin")) {
    warnings.push("VBA macros were not imported");
  }
  if (keys.some((key) => key.startsWith("xl/slicers/"))) {
    warnings.push("Slicers were not imported");
  }
  return warnings;
}

function xmlUnescape(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&")
    .replace(
      /&#x([0-9a-fA-F]+);/g,
      (_, hex) => String.fromCodePoint(parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)));
}

function xmlAttrs(text: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of text.matchAll(/([A-Za-z_][\w:.-]*)\s*=\s*"([^"]*)"/g)) {
    attrs[match[1]!] = xmlUnescape(match[2]!);
  }
  return attrs;
}

async function safeUnzipXlsx(
  bytes: Uint8Array,
  filename: string,
): Promise<Record<string, string | ArrayBuffer>> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch (error) {
    throw new SheetError(
      `Unable to read XLSX (${filename}): ${(error as Error).message}`,
    );
  }
  const entries = Object.values(zip.files).filter((entry) => !entry.dir);
  if (entries.length > MAX_XLSX_ENTRIES) {
    throw new SheetError("XLSX has too many entries");
  }
  let total = 0;
  for (const entry of entries) {
    const size = Number((entry as any)._data?.uncompressedSize ?? 0);
    if (size > MAX_XLSX_ENTRY_BYTES) {
      throw new SheetError("XLSX entry is too large");
    }
    total += size;
    if (total > MAX_XLSX_TOTAL_BYTES) {
      throw new SheetError("XLSX expands to too much data");
    }
  }
  const files: Record<string, string | ArrayBuffer> = {};
  try {
    for (const entry of entries) {
      const suffix = entry.name.split(".").pop()?.toLowerCase() ?? "";
      if (
        ["png", "jpeg", "jpg", "gif", "bmp", "tif", "webp"].includes(suffix)
      ) {
        const data = await entry.async("base64");
        files[entry.name] = `data:image/${suffix};base64,${data}`;
      } else if (suffix === "emf") {
        files[entry.name] = await entry.async("arraybuffer");
      } else {
        files[entry.name] = await entry.async("string");
      }
    }
  } catch (error) {
    throw new SheetError(
      `Unable to read XLSX (${filename}): ${(error as Error).message}`,
    );
  }
  return files;
}

function resolveWorksheetPaths(
  files: Record<string, string | ArrayBuffer>,
): Map<string, string> {
  const paths = new Map<string, string>();
  const workbook = files["xl/workbook.xml"];
  const rels = files["xl/_rels/workbook.xml.rels"];
  if (typeof workbook !== "string" || typeof rels !== "string") return paths;
  const relMap = new Map<string, string>();
  for (const match of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    const attrs = xmlAttrs(match[0]);
    if (attrs.Id && attrs.Target) {
      let target = attrs.Target.replace(/^\/+/, "");
      if (!target.startsWith("xl/")) target = `xl/${target}`;
      relMap.set(attrs.Id, target);
    }
  }
  for (const match of workbook.matchAll(/<sheet\b[^>]*>/g)) {
    const attrs = xmlAttrs(match[0]);
    const name = attrs.name;
    const rid = attrs["r:id"] ?? attrs.id;
    if (!name || !rid) continue;
    const target = relMap.get(rid);
    if (target) paths.set(name, target);
  }
  return paths;
}

function applyXlsxCellTypes(
  files: Record<string, string | ArrayBuffer>,
  sheets: Sheet[],
): void {
  const sheetPaths = resolveWorksheetPaths(files);
  for (const sheet of sheets) {
    const path = sheetPaths.get(sheet.name);
    if (!path) continue;
    const xml = files[path];
    if (typeof xml !== "string") continue;
    for (
      const match of xml.matchAll(
        /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g,
      )
    ) {
      const attrs = xmlAttrs(match[1] ?? "");
      const ref = attrs.r;
      if (!ref) continue;
      let pos: { r: number; c: number };
      try {
        pos = parseA1(ref);
      } catch {
        continue;
      }
      const cell = sheet.data[pos.r]?.[pos.c];
      if (!cell) continue;
      const inner = match[2] ?? "";
      const valueMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);
      const raw = valueMatch ? xmlUnescape(valueMatch[1]!) : undefined;
      const t = attrs.t;
      if (t === "b") {
        if (raw !== undefined) {
          const bool = raw.trim() === "1" ||
            raw.trim().toLowerCase() === "true";
          cell.v = bool;
          cell.m = bool ? "TRUE" : "FALSE";
          cell.ct = {
            ...(cell.ct ?? {}),
            fa: cell.ct?.fa ?? "General",
            t: "b",
          };
        }
      } else if (t === undefined || t === "n") {
        if (raw !== undefined && raw !== "") {
          const value = Number(raw);
          if (Number.isFinite(value)) {
            cell.v = value;
            if (cell.m === undefined || cell.m === raw) cell.m = raw;
            cell.ct = {
              ...(cell.ct ?? {}),
              fa: cell.ct?.fa ?? "General",
              t: "n",
            };
          }
        }
      } else if (t === "s") {
        // FortuneFile already resolved shared strings into text and (for rich text) ct.s.
        if (typeof cell.v === "string" && cell.m === undefined) cell.m = cell.v;
        if (cell.ct === undefined && typeof cell.v === "string") {
          cell.ct = { fa: "General", t: "s" };
        }
      } else if (t === "str") {
        if (raw !== undefined) {
          cell.v = raw;
          if (cell.m === undefined) cell.m = raw;
          cell.ct = {
            ...(cell.ct ?? {}),
            fa: cell.ct?.fa ?? "General",
            t: "s",
          };
        }
      } else if (t === "inlineStr") {
        if (cell.v === undefined) {
          const texts = [...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)]
            .map((item) => xmlUnescape(item[1]!));
          if (texts.length > 0) {
            const text = texts.join("");
            cell.v = text;
            cell.m = text;
          }
        }
      }
    }
  }
}

async function importXlsx(
  bytes: Uint8Array,
  filename: string,
): Promise<{ sheets: Sheet[]; warnings: string[] }> {
  const files = await safeUnzipXlsx(bytes, filename);
  const warnings = xlsxWarnings(files);
  let parsed: any;
  try {
    const fortuneFile = new FortuneFile(files, filename);
    fortuneFile.Parse();
    parsed = fortuneFile.serialize();
  } catch (error) {
    throw new SheetError(
      `Unable to parse XLSX (${filename}): ${(error as Error).message}`,
    );
  }
  if (!parsed || !Array.isArray(parsed.sheets) || parsed.sheets.length === 0) {
    throw new SheetError("XLSX contained no worksheets");
  }
  const sheets = normalizeSheets(parsed.sheets);
  applyXlsxCellTypes(files, sheets);
  return { sheets: recalculateSheets(sheets), warnings };
}

export interface CreateWorkbookSource {
  filename: string;
  bytes: Uint8Array;
  sheetName?: string;
}

export async function createWorkbookFromSource(
  source: CreateWorkbookSource,
): Promise<{ sheets: Sheet[]; warnings: string[] }> {
  const format = sheetSourceFormat(source.filename);
  if (format === "xlsx") return importXlsx(source.bytes, source.filename);
  const text = new TextDecoder().decode(source.bytes);
  const name = source.sheetName?.trim() ||
    defaultSheetNameFromFilename(source.filename);
  if (format === "json") {
    const rows = parseInputRows(text, "json");
    return { sheets: createWorkbookFromRows(rows, name), warnings: [] };
  }
  const rows = parseInputRows(text, format);
  return { sheets: createWorkbookFromRows(rows, name), warnings: [] };
}

export async function importIntoWorkbook(
  sheets: Sheet[],
  source: CreateWorkbookSource,
): Promise<{ sheets: Sheet[]; warnings: string[] }> {
  const format = sheetSourceFormat(source.filename);
  if (format === "xlsx") {
    return importXlsx(source.bytes, source.filename);
  }
  const text = new TextDecoder().decode(source.bytes);
  const rows = parseInputRows(text, format === "json" ? "json" : format);
  const name = source.sheetName?.trim() ||
    defaultSheetNameFromFilename(source.filename);
  const existing = sheets.find((sheet) => sheet.name === name);
  if (existing) {
    existing.data = matrixFromRows(
      rows,
      existing.data.length,
      existing.data[0]?.length ?? 0,
    );
    existing.config = {};
    delete existing.calcChain;
    return { sheets: recalculateSheets(sheets), warnings: [] };
  }
  const added = createWorkbookFromRows(rows, name);
  const next = [...sheets, ...added];
  reconcileSheetOrder(next);
  return { sheets: recalculateSheets(next), warnings: [] };
}

export async function exportWorkbook(
  sheets: Sheet[],
  format: "xlsx" | "csv" | "tsv",
  sheetName?: string,
): Promise<Uint8Array> {
  if (format === "csv" || format === "tsv") {
    const sheet = findSheet(sheets, sheetName);
    const bounds = usedBounds(sheet);
    const rows: string[][] = [];
    for (let r = bounds.r0; r <= bounds.r1; r++) {
      const row: string[] = [];
      for (let c = bounds.c0; c <= bounds.c1; c++) {
        const cell = sheet.data[r]?.[c] ?? null;
        row.push(cellDisplay(cell));
      }
      rows.push(row);
    }
    return new TextEncoder().encode(
      encodeDelimited(rows, format === "csv" ? "," : "\t"),
    );
  }
  const fakeRef = {
    current: {
      getAllSheets: () => sheets,
      getSheet: () => findSheet(sheets, sheetName),
    },
  };
  const blob = (await exportSheetExcel(fakeRef, "xlsx", false)) as Blob;
  return new Uint8Array(await blob.arrayBuffer());
}

export function addSheet(sheets: Sheet[], name: string): Sheet[] {
  const cleanName = name.trim();
  if (!cleanName) throw new SheetError("Sheet name is required");
  if (
    sheets.some((sheet) => sheet.name.toLowerCase() === cleanName.toLowerCase())
  ) {
    throw new SheetError(`Sheet already exists: ${cleanName}`);
  }
  if (cleanName.length > MAX_SHEET_NAME) {
    throw new SheetError(`Sheet name is too long: ${cleanName}`);
  }
  const sheet: Sheet = {
    id: sheetId(),
    name: cleanName,
    order: sheets.length,
    data: matrixFromRows([]),
    config: {},
  };
  return reconcileSheetOrder([...sheets, sheet]);
}

function renameFormulaRefs(formula: string, from: string, to: string): string {
  const quotedFrom = `'${from.replaceAll("'", "''")}'`;
  const quotedTo = `'${to.replaceAll("'", "''")}'`;
  const fromLower = from.toLowerCase();
  let out = "";
  let i = 0;
  while (i < formula.length) {
    const ch = formula[i]!;
    if (ch === '"') {
      out += ch;
      i += 1;
      while (i < formula.length) {
        const cur = formula[i]!;
        out += cur;
        i += 1;
        if (cur === '"') {
          if (formula[i] === '"') {
            out += '"';
            i += 1;
          } else {
            break;
          }
        }
      }
      continue;
    }
    if (ch === "'") {
      let j = i + 1;
      let raw = "";
      while (j < formula.length) {
        if (formula[j] === "'") {
          if (formula[j + 1] === "'") {
            raw += "'";
            j += 2;
            continue;
          }
          break;
        }
        raw += formula[j];
        j += 1;
      }
      const closing = j < formula.length && formula[j] === "'";
      if (
        closing && formula[j + 1] === "!" && raw.toLowerCase() === fromLower
      ) {
        out += `${quotedTo}!`;
        i = j + 2;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (
      formula.substring(i, i + from.length).toLowerCase() ===
        fromLower && formula[i + from.length] === "!"
    ) {
      const prev = i > 0 ? formula[i - 1]! : "";
      const validPrev = !/[A-Za-z0-9_'.]/.test(prev);
      const isSimple = /^[A-Za-z_][A-Za-z0-9_]*$/.test(from);
      if (validPrev && isSimple) {
        out += `${to}!`;
        i += from.length + 1;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function renameSheet(
  sheets: Sheet[],
  from: string,
  to: string,
): Sheet[] {
  const sheet = sheets.find((item) => item.name === from);
  if (!sheet) throw new SheetError(`Sheet not found: ${from}`);
  const clean = to.trim();
  if (!clean) throw new SheetError("Sheet name is required");
  if (clean.length > MAX_SHEET_NAME) {
    throw new SheetError(`Sheet name is too long: ${clean}`);
  }
  if (
    sheets.some((item) =>
      item !== sheet && item.name.toLowerCase() === clean.toLowerCase()
    )
  ) {
    throw new SheetError(`Sheet already exists: ${clean}`);
  }
  sheet.name = clean;
  for (const item of sheets) {
    for (const row of item.data) {
      for (const cell of row) {
        if (cell && typeof cell.f === "string") {
          cell.f = renameFormulaRefs(cell.f, from, clean);
        }
      }
    }
  }
  return recalculateSheets(sheets);
}

export function removeSheet(sheets: Sheet[], name: string): Sheet[] {
  if (sheets.length <= 1) {
    throw new SheetError("A workbook needs at least one sheet");
  }
  const next = sheets.filter((sheet) => sheet.name !== name);
  if (next.length === sheets.length) {
    throw new SheetError(`Sheet not found: ${name}`);
  }
  return reconcileSheetOrder(next);
}

export function duplicateSheet(
  sheets: Sheet[],
  name: string,
  asName?: string,
): Sheet[] {
  const source = sheets.find((sheet) => sheet.name === name);
  if (!source) throw new SheetError(`Sheet not found: ${name}`);
  const used = new Set(sheets.map((sheet) => sheet.name.toLowerCase()));
  let target = (asName?.trim() || `${source.name} (copy)`).slice(
    0,
    MAX_SHEET_NAME,
  );
  if (used.has(target.toLowerCase())) {
    throw new SheetError(`Sheet already exists: ${target}`);
  }
  const copy: Sheet = structuredClone(source);
  copy.id = sheetId();
  copy.name = target;
  copy.order = sheets.length;
  return reconcileSheetOrder([...sheets, copy]);
}

function comparableSheet(sheet: Sheet): Record<string, any> {
  const { data: _data, ...rest } = sheet;
  return rest;
}

function mergeSheetData(
  base: Sheet,
  incoming: Sheet,
  current: Sheet,
): SheetMatrix {
  const rowCount = Math.max(
    base.data.length,
    incoming.data.length,
    current.data.length,
  );
  const colCount = Math.max(
    base.data[0]?.length ?? 0,
    incoming.data[0]?.length ?? 0,
    current.data[0]?.length ?? 0,
  );
  const data: SheetMatrix = [];
  for (let r = 0; r < rowCount; r++) {
    const row: (Cell | null)[] = new Array(colCount).fill(null);
    for (let c = 0; c < colCount; c++) {
      const b = base.data[r]?.[c] ?? null;
      const i = incoming.data[r]?.[c] ?? null;
      const cur = current.data[r]?.[c] ?? null;
      const incomingChanged = !isDeepStrictEqual(i, b);
      row[c] = incomingChanged ? i : cur;
    }
    data.push(row);
  }
  return data;
}

function mergeSheet(base: Sheet, incoming: Sheet, current: Sheet): Sheet {
  const merged: Sheet = { ...incoming };
  const keys = new Set([
    ...Object.keys(base),
    ...Object.keys(incoming),
    ...Object.keys(current),
  ]);
  for (const key of keys) {
    if (key === "data") continue;
    const incomingChanged = !isDeepStrictEqual(incoming[key], base[key]);
    merged[key] = incomingChanged ? incoming[key] : current[key];
  }
  merged.data = mergeSheetData(base, incoming, current);
  return merged;
}

/** Merges a browser snapshot into a workbook that changed since that snapshot was loaded. */
export function mergeWorkbooks(
  baseInput: unknown,
  incomingInput: unknown,
  currentInput: unknown,
): Sheet[] {
  const base = normalizeSheets(baseInput);
  const incoming = normalizeSheets(incomingInput);
  const current = normalizeSheets(currentInput);
  const baseById = new Map(base.map((sheet) => [sheet.id, sheet]));
  const currentById = new Map(current.map((sheet) => [sheet.id, sheet]));
  const result: Sheet[] = [];
  const seen = new Set<string>();
  for (const inc of incoming) {
    seen.add(inc.id);
    const b = baseById.get(inc.id);
    const cur = currentById.get(inc.id);
    if (cur) {
      if (b) result.push(mergeSheet(b, inc, cur));
      else result.push(inc);
      continue;
    }
    if (!b) {
      result.push(inc);
      continue;
    }
    const localChanged = !isDeepStrictEqual(
      comparableSheet(inc),
      comparableSheet(b),
    ) || !isDeepStrictEqual(inc.data, b.data);
    if (localChanged) result.push(inc);
  }
  for (const cur of current) {
    if (seen.has(cur.id)) continue;
    const b = baseById.get(cur.id);
    if (!b) {
      result.push(cur);
      continue;
    }
    const remoteChanged = !isDeepStrictEqual(
      comparableSheet(cur),
      comparableSheet(b),
    ) || !isDeepStrictEqual(cur.data, b.data);
    if (remoteChanged) result.push(cur);
  }
  result.forEach((sheet, index) => {
    sheet.order = index;
  });
  return result;
}
