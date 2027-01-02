import { describe, expect, test } from "bun:test";
import ExcelJS from "exceljs";
import {
  addSheet,
  createWorkbookFromRows,
  createWorkbookFromSource,
  duplicateSheet,
  encodeDelimited,
  exportWorkbook,
  importIntoWorkbook,
  MAX_SHEET_COLS,
  normalizeSheets,
  parseA1,
  parseDelimited,
  parseInputRows,
  parseRange,
  readSheets,
  removeSheet,
  renameSheet,
  writeSheetRange,
} from "./sheet.ts";

describe("delimited text", () => {
  test("parses quoted fields, embedded newlines and escaped quotes", () => {
    const rows = parseDelimited(
      'name,memo\r\n"a, b","line1\nline2"\r\n"say ""hi""",x\n',
      ",",
    );
    expect(rows).toEqual([
      ["name", "memo"],
      ["a, b", "line1\nline2"],
      ['say "hi"', "x"],
    ]);
  });

  test("encodes fields that need quoting", () => {
    expect(encodeDelimited([["a,b", 'say "hi"', "line\nbreak"]], ",")).toBe(
      '"a,b","say ""hi""","line\nbreak"\n',
    );
  });

  test("coerces CSV numbers and keeps formulas", () => {
    const rows = parseInputRows("1,002,=A1+B1,,true\n", "csv");
    expect(rows).toEqual([[1, "002", "=A1+B1", null, "true"]]);
  });
});

describe("sheet workbook", () => {
  test("creates sheets and calculates formulas including cross-sheet references", () => {
    const sheets = createWorkbookFromRows(
      [["10", "20", "=A1+B1", "=Other!A1*2"]],
      "Main",
    );
    const other = createWorkbookFromRows([[5]], "Other")[0]!;
    const workbook = [...sheets, { ...other, order: 1 }];
    const recalculated = writeSheetRange(workbook, {
      range: "A1",
      rows: [[10]],
      sheet: "Main",
    });
    expect(recalculated[0]!.data[0]![2]!.v).toBe(30);
    expect(recalculated[0]!.data[0]![3]!.v).toBe(10);
  });

  test("writeSheetRange writes values and formulas and recalculates dependents", () => {
    let sheets = createWorkbookFromRows(
      [["1", "2", "=A1+B1"], ["", "", "=C1*10"]],
      "Sheet1",
    );
    expect(sheets[0]!.data[0]![2]!.v).toBe(3);
    expect(sheets[0]!.data[1]![2]!.v).toBe(30);
    sheets = writeSheetRange(sheets, {
      range: "A1",
      rows: [[5, 7]],
    });
    expect(sheets[0]!.data[0]![2]!.v).toBe(12);
    expect(sheets[0]!.data[1]![2]!.v).toBe(120);
    // Formula cell reading returns both value and formula.
    const json = JSON.parse(
      readSheets(sheets, { format: "json", range: "A1:C2" }),
    );
    expect(json.sheets[0].values).toEqual([[5, 7, 12], [null, null, 120]]);
    expect(json.sheets[0].formulas).toEqual([
      [null, null, "=A1+B1"],
      [null, null, "=C1*10"],
    ]);
    const valuesOnly = JSON.parse(
      readSheets(sheets, { format: "json", range: "A1:C2", valuesOnly: true }),
    );
    expect(valuesOnly.sheets[0].formulas).toBeUndefined();
    expect(readSheets(sheets, { format: "csv", range: "A1:C2" })).toBe(
      "5,7,12\n,,120\n",
    );
  });

  test("expands a sheet when writing outside the current bounds", () => {
    let sheets = createWorkbookFromRows([["a"]], "Sheet1");
    sheets = writeSheetRange(sheets, {
      range: "C5",
      rows: [["x", "y"]],
    });
    expect(sheets[0]!.data[4]![2]!.v).toBe("x");
    expect(sheets[0]!.data[4]![3]!.v).toBe("y");
    expect(readSheets(sheets, { format: "tsv", range: "C5:D5" })).toBe(
      "x\ty\n",
    );
  });

  test("sheet operations add, rename, duplicate and remove sheets", () => {
    let sheets = createWorkbookFromRows([["1"]], "One");
    sheets = addSheet(sheets, "Two");
    expect(sheets.map((s) => s.name)).toEqual(["One", "Two"]);
    expect(() => addSheet(sheets, "two")).toThrow();
    sheets = renameSheet(sheets, "Two", "Renamed");
    expect(sheets.map((s) => s.name)).toEqual(["One", "Renamed"]);
    sheets = duplicateSheet(sheets, "One", "Copy");
    expect(sheets.map((s) => s.name)).toEqual(["One", "Renamed", "Copy"]);
    sheets = removeSheet(sheets, "Renamed");
    expect(sheets.map((s) => s.name)).toEqual(["One", "Copy"]);
    expect(() => removeSheet(createWorkbookFromRows([], "Only"), "Only"))
      .toThrow();
  });

  test("imports and exports xlsx with values, formulas and styles", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Data");
    ws.getCell("A1").value = 10;
    ws.getCell("B1").value = 20;
    ws.getCell("C1").value = { formula: "A1+B1", result: 30 };
    ws.getCell("A2").value = "hello";
    ws.getCell("A2").font = { bold: true };
    ws.mergeCells("A3:B3");
    ws.getCell("A3").value = "merged";
    const input = new Uint8Array(await wb.xlsx.writeBuffer());

    const imported = await createWorkbookFromSource({
      filename: "sample.xlsx",
      bytes: input,
    });
    expect(imported.warnings).toEqual([]);
    expect(imported.sheets.map((s) => s.name)).toEqual(["Data"]);
    expect(imported.sheets[0]!.data[0]![2]!.v).toBe(30);
    expect(imported.sheets[0]!.config.merge).toBeTruthy();

    const written = writeSheetRange(imported.sheets, {
      range: "A1",
      rows: [[15]],
    });
    expect(written[0]!.data[0]![2]!.v).toBe(35);

    const exported = await exportWorkbook(written, "xlsx");
    const out = new ExcelJS.Workbook();
    await out.xlsx.load(exported as any);
    const outWs = out.getWorksheet("Data")!;
    expect(outWs.getCell("A1").value).toBe(15);
    expect(outWs.getCell("C1").value).toEqual({ formula: "A1+B1", result: 35 });
    expect(outWs.getCell("A2").font?.bold).toBe(true);
    expect(outWs.model.merges).toEqual(["A3:B3"]);

    const csv = await exportWorkbook(written, "csv", "Data");
    expect(new TextDecoder().decode(csv)).toContain("15,20,35");
  });

  test("imports into an existing workbook and warns about unsupported xlsx parts", async () => {
    const base = createWorkbookFromRows([["old"]], "Sheet1");
    const imported = await importIntoWorkbook(base, {
      filename: "rows.csv",
      bytes: new TextEncoder().encode("a,b\n1,2\n"),
      sheetName: "Replaced",
    });
    expect(imported.sheets.map((s) => s.name)).toEqual(["Sheet1", "Replaced"]);
    expect(imported.sheets[1]!.data[0]![0]!.v).toBe("a");

    const wb = new ExcelJS.Workbook();
    wb.addWorksheet("S").getCell("A1").value = "x";
    const bytes = new Uint8Array(await wb.xlsx.writeBuffer());
    const replaced = await importIntoWorkbook(base, {
      filename: "replacement.xlsx",
      bytes,
    });
    expect(replaced.sheets.map((s) => s.name)).toEqual(["S"]);
  });

  test("recalculates each sheet in place and keeps cross-sheet references", () => {
    const main = createWorkbookFromRows([[10]], "main")[0]!;
    const second = createWorkbookFromRows([[0]], "Second")[0]!;
    let sheets = [main, { ...second, order: 1 }];
    sheets = writeSheetRange(sheets, {
      sheet: "Second",
      range: "A1",
      rows: [["=1+1", "=main!A1*2"]],
    });
    expect(sheets[0]!.data[0]![0]!.v).toBe(10);
    expect(sheets[1]!.data[0]![0]!.v).toBe(2);
    expect(sheets[1]!.data[0]![1]!.v).toBe(20);
  });

  test("updates cross-sheet formulas when a sheet is renamed", () => {
    const main = createWorkbookFromRows(
      [[7, "=Other!A1*2"]],
      "main",
    )[0]!;
    const other = createWorkbookFromRows([[7]], "Other")[0]!;
    let sheets = [main, { ...other, order: 1 }];
    sheets = writeSheetRange(sheets, {
      sheet: "Other",
      range: "A1",
      rows: [[7]],
    });
    expect(sheets[0]!.data[0]![1]!.v).toBe(14);
    const renamed = renameSheet(sheets, "Other", "Renamed");
    expect(renamed[0]!.data[0]![1]!.f).toContain("Renamed!");
    expect(renamed[0]!.data[0]![1]!.v).toBe(14);
  });

  test("preserves numeric and boolean cell types through xlsx import and export", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Types");
    ws.getCell("A1").value = 10;
    ws.getCell("B1").value = 20.5;
    ws.getCell("C1").value = true;
    ws.getCell("D1").value = "text";
    const bytes = new Uint8Array(await wb.xlsx.writeBuffer());
    const imported = await createWorkbookFromSource({
      filename: "types.xlsx",
      bytes,
    });
    const cells = imported.sheets[0]!.data[0]!;
    expect(cells[0]!.v).toBe(10);
    expect(cells[1]!.v).toBe(20.5);
    expect(cells[2]!.v).toBe(true);
    expect(cells[3]!.v).toBe("text");
    const exported = await exportWorkbook(imported.sheets, "xlsx");
    const out = new ExcelJS.Workbook();
    await out.xlsx.load(exported as any);
    const outWs = out.getWorksheet("Types")!;
    expect(outWs.getCell("A1").value).toBe(10);
    expect(outWs.getCell("B1").value).toBe(20.5);
    expect(outWs.getCell("C1").value).toBe(true);
    expect(outWs.getCell("D1").value).toBe("text");
  });

  test("rejects oversized ranges and columns", () => {
    expect(() => parseA1("XFD1048576")).toThrow();
    expect(() => parseRange("A1:XFD1048576")).toThrow();
    expect(() =>
      normalizeSheets([{
        name: "Too wide",
        data: [new Array(MAX_SHEET_COLS + 1).fill(null)],
      }])
    ).toThrow();
    const sheets = createWorkbookFromRows([[1]], "S");
    expect(() =>
      writeSheetRange(sheets, { range: "A1", rows: [new Array(300).fill(1)] })
    ).toThrow();
  });
});
