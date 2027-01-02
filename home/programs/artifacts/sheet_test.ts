import { describe, expect, test } from "bun:test";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import {
  addSheet,
  createWorkbookFromRows,
  createWorkbookFromSource,
  duplicateSheet,
  encodeDelimited,
  exportWorkbook,
  importIntoWorkbook,
  makeCell,
  MAX_SHEET_COLS,
  MAX_SHEET_ROWS,
  normalizeSheets,
  parseA1,
  parseDelimited,
  parseInputRows,
  parseRange,
  readSheets,
  recalculateSheets,
  removeSheet,
  renameSheet,
  rewriteRenamedSheets,
  SheetError,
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

  test("rejects formula amplification, huge ranges, and overlong formulas", () => {
    let sheets = createWorkbookFromRows([[1]], "S");
    expect(() =>
      writeSheetRange(sheets, {
        range: "B1",
        rows: [['=REPT("A",100000000)']],
      })
    ).toThrow(SheetError);

    sheets = createWorkbookFromRows([[1]], "S");
    expect(() =>
      writeSheetRange(sheets, {
        range: "B1",
        rows: [['=REPT(REPT("A",10000),10000)']],
      })
    ).toThrow(SheetError);

    sheets = createWorkbookFromRows([[1]], "S");
    expect(() =>
      writeSheetRange(sheets, {
        range: "B1",
        rows: [["=SUM(A1:XFD1048576)"]],
      })
    ).toThrow(SheetError);

    sheets = createWorkbookFromRows([[1]], "S");
    expect(() =>
      writeSheetRange(sheets, {
        range: "B1",
        rows: [["=" + "1".repeat(9000)]],
      })
    ).toThrow(SheetError);

    for (
      const formula of [
        "=DEC2BIN(1,500000000)",
        '=HEX2OCT("F",500000000)',
        '=REGEXREPLACE("aaaa","a","bb")',
        '=REGEXMATCH("a","(a+)+$")',
        '=WORKDAY(1,"Infinity")',
        '=CRITBINOM("Infinity",0.5,0.5)',
        '=WORKDAY(1,1000000,SPLIT(REPT("1,",16000),","))',
        '=NETWORKDAYS(1,1000000,SPLIT(REPT("1,",16000),","))',
        '=NETWORKDAYS("0x2C3D40",2899265,SPLIT(REPT("1,",16000),","))',
        '=NETWORKDAYS(DATE(1970,1,1),0,SPLIT(REPT("1,",16000),","))',
        '=LCM("Infinity")',
        "=LCM(1000000001)",
        '=GCD("Infinity")',
        "=WORKDAY(0,100000,A2:A500)",
      ]
    ) {
      sheets = createWorkbookFromRows([[1]], "S");
      expect(() => writeSheetRange(sheets, { range: "B1", rows: [[formula]] }))
        .toThrow(SheetError);
    }

    const blankHolidays = normalizeSheets([{
      name: "BlankHolidays",
      data: [
        [{
          v: new Array(1000).fill(null),
          m: "",
          ct: { fa: "General", t: "s" },
        }],
        [{ f: "=WORKDAY(1,100000,A1)" }],
      ],
    }]);
    expect(() => recalculateSheets(blankHolidays)).toThrow(SheetError);

    let nested: unknown = "Infinity";
    for (let i = 0; i < 12; i++) nested = [nested];
    const nestedSheets = normalizeSheets([{
      name: "Nested",
      data: [[{
        v: nested,
        m: "",
        ct: { fa: "General", t: "s" },
      }]],
    }]);
    expect(() =>
      writeSheetRange(nestedSheets, {
        range: "B1",
        rows: [["=LCM(A1)"]],
      })
    ).toThrow(SheetError);

    sheets = createWorkbookFromRows([[1]], "S");
    const ok = writeSheetRange(sheets, {
      range: "B1",
      rows: [['=REPT("A",5)', '=DEC2BIN(5,8)&"x"']],
    });
    expect(ok[0]!.data[0]![1]!.v).toBe("AAAAA");
    expect(ok[0]!.data[0]![2]!.v).toBe("00000101x");
  });

  test("stops parsing delimited input as soon as row or column limits pass", () => {
    expect(() => parseDelimited("\n".repeat(MAX_SHEET_ROWS + 2), ","))
      .toThrow(SheetError);
    expect(() => parseDelimited(",".repeat(MAX_SHEET_COLS + 2), ","))
      .toThrow(SheetError);
  });

  test("quotes renamed sheet references and rewrites browser renames", () => {
    const main = createWorkbookFromRows(
      [[7, "=Other!A1*2"]],
      "Main",
    )[0]!;
    const other = createWorkbookFromRows([[7]], "Other")[0]!;
    const sheets = [main, { ...other, order: 1 }];
    const renamed = renameSheet(sheets, "Other", "Raw Data");
    expect(renamed[0]!.data[0]![1]!.f).toBe("='Raw Data'!A1*2");
    expect(renamed[0]!.data[0]![1]!.v).toBe(14);

    const before = [structuredClone(main), structuredClone(other)];
    before[0]!.data[0]![1]!.f = "=Other!A1*2";
    const after = [structuredClone(main), structuredClone(other)];
    after[0]!.data[0]![1]!.f = "=Other!A1*2";
    after[1]!.name = "Raw Data";
    const rewritten = rewriteRenamedSheets(before, after);
    expect(rewritten.changed).toBe(true);
    expect(after[0]!.data[0]![1]!.f).toBe("='Raw Data'!A1*2");
  });

  test(
    "rejects a forged xlsx entry that expands past the streaming limit",
    async () => {
      const zip = new JSZip();
      zip.file("xl/workbook.xml", "<workbook/>");
      zip.file(
        "xl/worksheets/sheet1.xml",
        Buffer.alloc(33 * 1024 * 1024, 65),
      );
      const raw = Buffer.from(
        await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }),
      );
      const centralSig = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
      let offset = 0;
      let patched = false;
      while ((offset = raw.indexOf(centralSig, offset)) !== -1) {
        const nameLength = raw.readUInt16LE(offset + 28);
        const name = raw
          .subarray(offset + 46, offset + 46 + nameLength)
          .toString("utf8");
        if (name === "xl/worksheets/sheet1.xml") {
          raw.writeUInt32LE(100, offset + 24);
          const localOffset = raw.readUInt32LE(offset + 42);
          raw.writeUInt32LE(100, localOffset + 22);
          patched = true;
        }
        offset += 4;
      }
      expect(patched).toBe(true);
      await expect(
        createWorkbookFromSource({ filename: "bomb.xlsx", bytes: raw }),
      ).rejects.toThrow(SheetError);
    },
    20_000,
  );

  test("recalculates long cross-sheet dependency chains even with volatile cells", () => {
    const build = (n: number, extra?: string) => {
      const mainData: unknown[][] = [[1]];
      const otherData: unknown[][] = [];
      for (let i = 0; i < n; i++) {
        otherData.push([`=Main!A${i + 1}+1`]);
        if (i + 1 < n) mainData.push([`=Other!A${i + 1}+1`]);
      }
      if (extra) mainData.push([extra]);
      return recalculateSheets(
        normalizeSheets([
          {
            name: "Main",
            data: mainData.map((row) => row.map((v) => makeCell(v))),
          },
          {
            name: "Other",
            data: otherData.map((row) => row.map((v) => makeCell(v))),
          },
        ]),
      );
    };
    for (const n of [15, 105]) {
      const sheets = build(n, '="NOW()"');
      expect(sheets[0]!.data[n - 1]![0]!.v).toBe(2 * n - 1);
      expect(sheets[1]!.data[n - 1]![0]!.v).toBe(2 * n);
    }
    const volatile = build(15, "=RAND()");
    expect(volatile[0]!.data[14]![0]!.v).toBe(29);
    expect(volatile[1]!.data[14]![0]!.v).toBe(30);
  });

  test("decodes XML entities in xlsx sheet names and keeps cell types", async () => {
    const wb = new ExcelJS.Workbook();
    for (const name of ["R&D", "Plain"]) {
      const ws = wb.addWorksheet(name);
      ws.getCell("A1").value = 10;
      ws.getCell("B1").value = true;
    }
    wb.getWorksheet("Plain")!.getCell("C1").value = {
      formula: "'R&D'!A1*2",
    } as any;
    const bytes = new Uint8Array(await wb.xlsx.writeBuffer());
    const imported = await createWorkbookFromSource({
      filename: "names.xlsx",
      bytes,
    });
    const special = imported.sheets.find((sheet) => sheet.name === "R&D")!;
    expect(special).toBeDefined();
    expect(special.data[0]![0]!.v).toBe(10);
    expect(special.data[0]![1]!.v).toBe(true);
    const plain = imported.sheets.find((sheet) => sheet.name === "Plain")!;
    expect(plain.data[0]![2]!.v).toBe(20);
  });

  test("bounds total formula output across a workbook", () => {
    const rows = Array.from({ length: 600 }, () => ['=REPT("A",32767)']);
    expect(() => createWorkbookFromRows(rows, "Many")).toThrow(SheetError);
    const hidden = Array.from({ length: 600 }, () => [
      '=LEN(REPT("A",32767))',
    ]);
    expect(() => createWorkbookFromRows(hidden, "Hidden")).toThrow(SheetError);
  });

  test("rejects operator-concatenated intermediate strings and dense volatile sheets", () => {
    const long = "A".repeat(32767);
    const base = createWorkbookFromRows([[long]], "Concat");
    expect(() =>
      writeSheetRange(base, {
        range: "B1",
        rows: [["=LEN(A1&A1&A1&A1)"]],
      })
    ).toThrow(SheetError);

    const refWorkbook = createWorkbookFromRows([[long]], "Refs");
    const refSheets = writeSheetRange(refWorkbook, {
      range: "B1",
      rows: Array.from({ length: 600 }, () => ["=LEN(A1)"]),
    });
    for (let r = 0; r < 600; r++) {
      expect(refSheets[0]!.data[r]![1]!.v).toBe(32767);
    }

    const generated = createWorkbookFromRows([['=REPT("A",32767)']], "Gen");
    const generatedSheets = writeSheetRange(generated, {
      range: "B1",
      rows: Array.from({ length: 600 }, () => ["=LEN(A1)"]),
    });
    for (let r = 0; r < 600; r++) {
      expect(generatedSheets[0]!.data[r]![1]!.v).toBe(32767);
    }

    const bypass = createWorkbookFromRows(
      [[long], ["B".repeat(65534)]],
      "Bypass",
    );
    expect(() =>
      writeSheetRange(bypass, { range: "C1", rows: [["=LEN(A1&A1)"]] })
    ).toThrow(SheetError);

    const rows = Array.from({ length: 1000 }, () => ["=1+1"]);
    rows.push(["=RAND()"], ["=rand()"], ["=Rand()"], ["=randbetween(1,3)"]);
    rows.push(["=now()"]);
    const started = Date.now();
    const sheets = createWorkbookFromRows(rows, "Dense");
    expect(sheets[0]!.data[0]![0]!.v).toBe(2);
    for (const index of [1000, 1001, 1002, 1003]) {
      expect(typeof sheets[0]!.data[index]![0]!.v).toBe("number");
    }
    expect(typeof sheets[0]!.data[1004]![0]!.v).toBe("number");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test("evaluates dates as serials and common lookup/logical/text functions", () => {
    const sheets = createWorkbookFromRows([
      [1, "one", 10],
      [2, "two", 20],
      [3, "three", 30],
      [
        "=VLOOKUP(2,A1:C3,2,FALSE)",
        "=HLOOKUP(1,A1:C3,2,FALSE)",
        "=AND(TRUE,FALSE)",
        "=OR(TRUE,FALSE)",
      ],
      [
        '=TEXT(1234.5,"#,##0.00")',
        '=JOIN("-",B1:B3)',
        '=IFERROR(1/0,"err")',
        '=IFERROR(1,"err")',
      ],
      [
        "=ISBLANK(Z99)",
        "=DATE(2024,2,29)",
        "=DATE(2024,2,29)+1",
        "=INT(DATE(2024,2,29))",
      ],
      [
        "=TODAY()",
        "=TODAY()+1",
        "=YEAR(DATE(2024,2,29))",
        "=DATE(2024,2,29)>TODAY()",
      ],
    ], "Sheet1");
    const cell = (r: number, c: number) => sheets[0]!.data[r]![c]!;
    expect(cell(3, 0).v).toBe("two");
    expect(cell(3, 1).v).toBe(2);
    expect(cell(3, 2).v).toBe(false);
    expect(cell(3, 3).v).toBe(true);
    expect(cell(4, 0).v).toBe("1,234.50");
    expect(cell(4, 0).m).toBe("1,234.50");
    expect(cell(4, 1).v).toBe("one-two-three");
    expect(cell(4, 2).v).toBe("err");
    expect(cell(4, 3).v).toBe(1);
    expect(cell(5, 0).v).toBe(true);
    expect(cell(5, 1).v).toBe(45351);
    expect(cell(5, 2).v).toBe(45352);
    expect(cell(5, 3).v).toBe(45351);
    expect(typeof cell(6, 0).v).toBe("number");
    expect(cell(6, 1).v).toBe(cell(6, 0).v + 1);
    expect(cell(6, 2).v).toBe(2024);
    expect(cell(6, 3).v).toBe(false);
    expect(cell(5, 1).f).toBe("=DATE(2024,2,29)");
  });

  test("resolves cross-sheet references case-insensitively without rewriting the formula", () => {
    const main = createWorkbookFromRows(
      [["=data!A1*2", "=Data!A1*2"]],
      "Main",
    );
    const data = createWorkbookFromRows([[5]], "Data")[0]!;
    const sheets = writeSheetRange([...main, { ...data, order: 1 }], {
      sheet: "Main",
      range: "C1",
      rows: [[1]],
    });
    expect(sheets[0]!.data[0]![0]!.v).toBe(10);
    expect(sheets[0]!.data[0]![1]!.v).toBe(10);
    const parsed = JSON.parse(
      readSheets(sheets, { sheet: "Main", range: "A1:B1", format: "json" }),
    );
    expect(parsed.sheets[0].formulas).toEqual([[
      "=data!A1*2",
      "=Data!A1*2",
    ]]);
  });

  test("preserves cell formatting when writing ranges", () => {
    let sheets = createWorkbookFromRows([["a"]], "S");
    Object.assign(sheets[0]!.data[0]![0]!, {
      bg: "#ff0000",
      bl: 1,
      fc: "#00ff00",
      ct: { fa: "0.00", t: "s" },
    });
    sheets = writeSheetRange(sheets, { range: "A1", rows: [["changed"]] });
    const cell = sheets[0]!.data[0]![0]!;
    expect(cell.v).toBe("changed");
    expect(cell.bg).toBe("#ff0000");
    expect(cell.bl).toBe(1);
    expect(cell.fc).toBe("#00ff00");
    expect(cell.ct?.fa).toBe("0.00");
  });

  test("validates sheet names and honors sheet selection in XLSX I/O", async () => {
    let sheets = createWorkbookFromRows([["a"]], "Imp");
    expect(() => addSheet(sheets, "a/b")).toThrow(SheetError);
    expect(() => addSheet(sheets, "x[y]")).toThrow(SheetError);
    expect(() => renameSheet(sheets, "Imp", "a/b")).toThrow(SheetError);
    expect(() => duplicateSheet(sheets, "Imp", "a/b")).toThrow(SheetError);

    const importedCsv = await importIntoWorkbook(sheets, {
      filename: "imp.csv",
      bytes: new TextEncoder().encode("new,2\n"),
    });
    expect(importedCsv.sheets.map((s) => s.name)).toEqual(["Imp"]);
    expect(importedCsv.sheets[0]!.data[0]![0]!.v).toBe("new");

    const sourceWb = new ExcelJS.Workbook();
    sourceWb.addWorksheet("src").getCell("A1").value = 9;
    const sourceBytes = new Uint8Array(await sourceWb.xlsx.writeBuffer());
    const created = await createWorkbookFromSource({
      filename: "src.xlsx",
      bytes: sourceBytes,
      sheetName: "Main",
    });
    expect(created.sheets.map((s) => s.name)).toEqual(["Main"]);

    const multiWb = new ExcelJS.Workbook();
    multiWb.addWorksheet("Alpha").getCell("A1").value = 11;
    multiWb.addWorksheet("Beta").getCell("A1").value = 22;
    const multiBytes = new Uint8Array(await multiWb.xlsx.writeBuffer());
    const multi = await createWorkbookFromSource({
      filename: "multi.xlsx",
      bytes: multiBytes,
    });
    const onlyBeta = await exportWorkbook(multi.sheets, "xlsx", "Beta");
    const betaBook = new ExcelJS.Workbook();
    await betaBook.xlsx.load(onlyBeta as any);
    expect(betaBook.worksheets.map((ws) => ws.name)).toEqual(["Beta"]);

    const base = createWorkbookFromRows([["a"]], "Imp");
    const extra = addSheet(base, "Extra");
    const target = await importIntoWorkbook(extra, {
      filename: "src.xlsx",
      bytes: sourceBytes,
      sheetName: "Extra",
    });
    expect(target.sheets.map((s) => s.name)).toEqual(["Imp", "Extra"]);
    const extraSheet = target.sheets.find((s) => s.name === "Extra")!;
    expect(extraSheet.data[0]![0]!.v).toBe(9);
    expect(target.sheets.find((s) => s.name === "Imp")!.data[0]![0]!.v)
      .toBe("a");
  });
});
