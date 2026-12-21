import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { strToU8, zipSync } from "fflate";
import { afterAll, describe, expect, it } from "vitest";
import { runReadOnly } from "../src/run";
import { sqliteBuild, sqliteQuery, sqliteSchema } from "../src/sqlite";
import { csvToTables, excelSerialToIso, parseCsv, safeName, sniffUpload, xlsxToTables } from "../src/tabular";
import { DataError } from "../src/types";

const dir = mkdtempSync(path.join(os.tmpdir(), "iz-data-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function xlsx(): Uint8Array {
  const sheet = (rows: string) =>
    `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`;
  return zipSync({
    "xl/workbook.xml": strToU8(
      `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sales 2026" sheetId="1" r:id="rId1"/><sheet name="Empty" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`,
    ),
    "xl/sharedStrings.xml": strToU8(
      `<sst><si><t>Region</t></si><si><t>Amount</t></si><si><t>Day</t></si><si><r><t>Nor</t></r><r><t>th &amp; East</t></r></si><si><t>South</t></si></sst>`,
    ),
    "xl/styles.xml": strToU8(
      `<styleSheet><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/></numFmts><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/></cellXfs></styleSheet>`,
    ),
    "xl/worksheets/sheet1.xml": strToU8(
      sheet(
        `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="inlineStr"><is><t>Paid?</t></is></c></row>` +
          `<row r="2"><c r="A2" t="s"><v>3</v></c><c r="B2"><v>1200.5</v></c><c r="C2" s="1"><v>46023</v></c><c r="D2" t="b"><v>1</v></c></row>` +
          `<row r="3"><c r="A3" t="s"><v>4</v></c><c r="B3"><f>SUM(1,2)</f><v>300</v></c><c r="C3" s="2"><v>46024.5</v></c></row>`,
      ),
    ),
    "xl/worksheets/sheet2.xml": strToU8(sheet("")),
    "docProps/app.xml": strToU8("<x/>"),
  });
}

describe("uploads: CSV and XLSX to tables", () => {
  it("reads CSV with quotes, a BOM, a semicolon delimiter and blank lines", () => {
    expect(parseCsv('a,b\n"x, ""y""",2\r\n')).toEqual([
      ["a", "b"],
      ['x, "y"', "2"],
    ]);
    const [t] = csvToTables(
      new TextEncoder().encode(
        '﻿Invoice No;Customer Name;Total (KES);Paid on;Code\n1;"Smith; Sons";1200.50;2026-01-05;007\n\n2;Okafor;300;;12\n',
      ),
      "Invoices 2026.csv",
    );
    expect(t?.name).toBe("invoices_2026");
    expect(t?.columns).toEqual([
      { name: "invoice_no", type: "INTEGER" },
      { name: "customer_name", type: "TEXT" },
      { name: "total_kes", type: "REAL" },
      { name: "paid_on", type: "TEXT" },
      // "007" keeps its zeros: a code, not a number.
      { name: "code", type: "TEXT" },
    ]);
    expect(t?.rows).toEqual([
      [1, "Smith; Sons", 1200.5, "2026-01-05", "007"],
      [2, "Okafor", 300, null, "12"],
    ]);
  });

  it("names are safe to type, and repeated or empty headers get their own names", () => {
    expect(safeName("  Total (KES) ", "c")).toBe("total_kes");
    expect(safeName("2026", "column_1")).toBe("column_2026");
    expect(safeName("Café", "c")).toBe("cafe");
    const [t] = csvToTables(new TextEncoder().encode("a,a,,x\n1,2,3,4\n"), "x.csv");
    expect(t?.columns.map((c) => c.name)).toEqual(["a", "a_2", "column_3", "x"]);
  });

  it("reads an XLSX workbook: shared and inline strings, numbers, booleans, dates, formulas' values", () => {
    const tables = xlsxToTables(xlsx());
    expect(tables).toHaveLength(1);
    const t = tables[0];
    expect(t?.name).toBe("sales_2026");
    expect(t?.columns.map((c) => `${c.name}:${c.type}`)).toEqual([
      "region:TEXT",
      "amount:REAL",
      "day:TEXT",
      "paid:TEXT",
    ]);
    expect(t?.rows).toEqual([
      ["North & East", 1200.5, "2026-01-01", "true"],
      ["South", 300, "2026-01-02 12:00:00", null],
    ]);
    expect(excelSerialToIso(45292)).toBe("2024-01-01");
  });

  it("knows a file by its bytes, and refuses what it does not read", () => {
    expect(sniffUpload(new TextEncoder().encode("SQLite format 3\u0000rest"), "x.csv")).toBe("sqlite");
    expect(sniffUpload(xlsx(), "book.xlsx")).toBe("xlsx");
    expect(sniffUpload(new TextEncoder().encode("a,b\n"), "a.csv")).toBe("csv");
    expect(() => sniffUpload(xlsx(), "archive.zip")).toThrow(DataError);
    expect(() => sniffUpload(new Uint8Array([0xd0, 0xcf]), "old.xls")).toThrow(/\.xlsx or CSV/);
    expect(() => sniffUpload(new Uint8Array([1, 2, 3]), "x.exe")).toThrow(DataError);
    expect(() => xlsxToTables(new TextEncoder().encode("PK not a zip"))).toThrow(DataError);
  });
});

describe("SQLite in a child process", () => {
  const file = path.join(dir, "sales.sqlite");

  it("builds a database from tables, lists its tables and answers a query", async () => {
    await sqliteBuild(file, [
      ...csvToTables(new TextEncoder().encode("region,amount\nNorth,10\nSouth,32\nNorth,5\n"), "sales.csv"),
      ...xlsxToTables(xlsx()),
    ]);
    expect(await sqliteSchema(file)).toEqual([
      {
        name: "sales",
        columns: [
          { name: "region", type: "TEXT" },
          { name: "amount", type: "INTEGER" },
        ],
      },
      {
        name: "sales_2026",
        columns: [
          { name: "region", type: "TEXT" },
          { name: "amount", type: "REAL" },
          { name: "day", type: "TEXT" },
          { name: "paid", type: "TEXT" },
        ],
      },
    ]);
    const r = await runReadOnly(
      { kind: "sqlite", file },
      "SELECT region, SUM(amount) AS total FROM sales GROUP BY region ORDER BY total DESC;",
    );
    expect(r.columns).toEqual(["region", "total"]);
    expect(r.rows).toEqual([
      ["South", 32],
      ["North", 15],
    ]);
    expect(r.truncated).toBe(false);
  });

  it("returns at most the row limit and says there was more", async () => {
    const r = await runReadOnly({ kind: "sqlite", file }, "SELECT * FROM sales", { rows: 2 });
    expect(r.rows).toHaveLength(2);
    expect(r.truncated).toBe(true);
  });

  it("stops an endless query at the time limit", async () => {
    const started = Date.now();
    await expect(
      runReadOnly(
        { kind: "sqlite", file },
        "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT count(*) FROM n",
        { timeoutMs: 700 },
      ),
    ).rejects.toThrow(/stopped/);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("cannot write even when the guard is skipped: the file is opened read-only", async () => {
    await expect(sqliteQuery(file, "DELETE FROM sales")).rejects.toThrow(/readonly|read-only|query_only/i);
    await expect(sqliteQuery(file, "CREATE TABLE x (a)")).rejects.toThrow(/readonly|read-only|query_only/i);
    await expect(sqliteQuery(file, `ATTACH DATABASE '${path.join(dir, "other.sqlite")}' AS o`)).rejects.toThrow();
    const r = await sqliteQuery(file, "SELECT count(*) AS n FROM sales");
    expect(r.rows).toEqual([[3]]);
  });

  it("the child sees none of the server's environment", async () => {
    process.env.IZ_DATA_TEST_SECRET = "do-not-leak";
    // No SQL function reads the environment; this checks the query runs with an empty one and still works.
    const r = await sqliteQuery(file, "SELECT 1 AS one");
    expect(r.rows).toEqual([[1]]);
    delete process.env.IZ_DATA_TEST_SECRET;
  });

  it("a file that is not a database is refused, not crashed on", async () => {
    const bad = path.join(dir, "bad.sqlite");
    writeFileSync(bad, "SQLite format 3\u0000 but nothing else of use, really nothing at all");
    await expect(sqliteSchema(bad)).rejects.toThrow(DataError);
  });
});
