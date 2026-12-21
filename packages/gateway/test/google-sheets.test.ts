import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { a1Range, GOOGLE_SHEETS_KINDS, googleSheetsScopes } from "../src/connectors/google-sheets";
import { call, expectWriteSwitch, openKind } from "./connector-harness";
import { type MockServer, startMock } from "./mock-server";

/** Google Sheets against a stand-in of the Sheets API v4 and Drive's file list. */
const def = GOOGLE_SHEETS_KINDS.google_sheets!;
const ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
let g: MockServer;
const big = Array.from({ length: 600 }, (_, i) => [`r${i}`, i]);

beforeAll(async () => {
  g = await startMock((r) => {
    if (r.auth !== "Bearer at-g-1")
      return { status: 401, json: { error: { message: "Request had invalid authentication credentials." } } };
    const p = decodeURIComponent(r.path);
    if (p === "/drive/v3/files")
      return { json: { files: [{ id: ID, name: "Invoices 2026", modifiedTime: "2026-12-01" }] } };
    if (p === `/v4/spreadsheets/${ID}` && r.method === "GET")
      return {
        json: {
          spreadsheetId: ID,
          properties: { title: "Invoices 2026" },
          sheets: [
            { properties: { sheetId: 0, title: "Sheet1", gridProperties: { rowCount: 1000, columnCount: 26 } } },
          ],
        },
      };
    if (p === `/v4/spreadsheets/${ID}/values/Sheet1!A1:B2`)
      return {
        json: {
          range: "Sheet1!A1:B2",
          values: [
            ["No", "Total"],
            ["4471", "1200"],
          ],
        },
      };
    if (p === `/v4/spreadsheets/${ID}/values/Big`) return { json: { range: "Big!A1:B600", values: big } };
    if (p === `/v4/spreadsheets/${ID}/values/Missing!A1`)
      return { status: 400, json: { error: { message: "Unable to parse range: Missing!A1" } } };
    if (p === `/v4/spreadsheets/${ID}/values/Sheet1!A:B:append` && r.method === "POST")
      return { json: { updates: { updatedRange: "Sheet1!A3:B3", updatedRows: r.body.values.length } } };
    if (p === `/v4/spreadsheets/${ID}/values/'Q4 Sales'!B2:C3` && r.method === "PUT")
      return { json: { updatedRange: "'Q4 Sales'!B2:C3", updatedCells: 4 } };
    if (p === `/v4/spreadsheets/${ID}/values/Sheet1!C:C:clear` && r.method === "POST")
      return { json: { clearedRange: "Sheet1!C1:C1000" } };
    if (p === `/v4/spreadsheets/${ID}:batchUpdate`)
      return {
        json: {
          replies: [{ addSheet: { properties: { sheetId: 7, title: r.body.requests[0].addSheet.properties.title } } }],
        },
      };
    return { status: 404, json: { error: { message: `no route ${r.method} ${p}` } } };
  });
});
afterAll(() => g.close());

const env = () => ({ GOOGLE_API_BASE: g.url, GOOGLE_SHEETS_API_BASE: g.url });
const open = (config: Record<string, unknown> = {}) => openKind(def, { token: "at-g-1", env: env(), config });

describe("Google Sheets", () => {
  it("has the right scopes and write switch", async () => {
    await expectWriteSwitch(def);
    expect(googleSheetsScopes({})).toEqual([
      "https://www.googleapis.com/auth/spreadsheets.readonly",
      "https://www.googleapis.com/auth/drive.metadata.readonly",
    ]);
    expect(googleSheetsScopes({ allowWrite: true })[0]).toBe("https://www.googleapis.com/auth/spreadsheets");
  });

  it("finds spreadsheets through Drive, reads tabs and ranges", async () => {
    const c = open();
    expect(await call(c, "find_spreadsheets", { query: "invoice's" })).toEqual([
      { id: ID, name: "Invoices 2026", modified: "2026-12-01" },
    ]);
    expect(g.requests.at(-1)!.query.get("q")).toBe(
      "mimeType='application/vnd.google-apps.spreadsheet' and trashed=false and name contains 'invoice\\'s'",
    );
    expect(await call(c, "read_sheet", { spreadsheet: `https://docs.google.com/spreadsheets/d/${ID}/edit` })).toEqual({
      id: ID,
      title: "Invoices 2026",
      tabs: [{ id: 0, title: "Sheet1", rows: 1000, columns: 26 }],
    });
    expect(await call(c, "read_range", { spreadsheet: ID, range: "Sheet1!A1:B2" })).toEqual({
      range: "Sheet1!A1:B2",
      values: [
        ["No", "Total"],
        ["4471", "1200"],
      ],
    });
    const cut = await call(c, "read_range", { spreadsheet: ID, range: "Big" });
    expect(cut.values).toHaveLength(500);
    expect(cut.note).toMatch(/500 of 600/);
  });

  it("checks ids, ranges and values before calling, and passes Google's errors on", async () => {
    const c = open({ allowWrite: true });
    const before = g.requests.length;
    await expect(c.callTool("read_sheet", { spreadsheet: "../x" })).rejects.toThrow(/spreadsheet id/);
    for (const range of ["Sheet1!A1:B2;DROP", "=IMPORTXML(1)", "Sheet1!A1:B2!C3", "a/b"])
      await expect(c.callTool("read_range", { spreadsheet: ID, range })).rejects.toThrow(/A1 range/);
    await expect(c.callTool("append_rows", { spreadsheet: ID, range: "Sheet1!A:B", values: [] })).rejects.toThrow(
      /list of rows/,
    );
    await expect(
      c.callTool("append_rows", { spreadsheet: ID, range: "Sheet1!A:B", values: [[{ a: 1 }]] }),
    ).rejects.toThrow(/plain value/);
    await expect(c.callTool("add_sheet", { spreadsheet: ID, title: "a/b" })).rejects.toThrow(/tab name/);
    expect(g.requests.length).toBe(before);
    expect(a1Range({ range: "'It''s'!A1" })).toBe(encodeURIComponent("'It''s'!A1"));
    await expect(c.callTool("read_range", { spreadsheet: ID, range: "Missing!A1" })).rejects.toThrow(
      /HTTP 400 .*Unable to parse/,
    );
  });

  it("appends, updates, clears and adds tabs with changes allowed only, always as raw values", async () => {
    await expect(
      open().callTool("append_rows", { spreadsheet: ID, range: "Sheet1!A:B", values: [["x"]] }),
    ).rejects.toThrow(/switched off/);
    const c = open({ allowWrite: true });
    expect(
      await call(c, "append_rows", { spreadsheet: ID, range: "Sheet1!A:B", values: [["4472", 99, true, null]] }),
    ).toEqual({
      appended: 1,
      range: "Sheet1!A3:B3",
    });
    const last = g.requests.at(-1)!;
    expect(last.query.get("valueInputOption")).toBe("RAW");
    expect(last.body).toEqual({ majorDimension: "ROWS", values: [["4472", 99, true, ""]] });
    expect(
      await call(c, "update_range", {
        spreadsheet: ID,
        range: "'Q4 Sales'!B2:C3",
        values: [
          ["=1+1", "b"],
          ["c", "d"],
        ],
      }),
    ).toEqual({
      updated: 4,
      range: "'Q4 Sales'!B2:C3",
    });
    expect(g.requests.at(-1)!.query.get("valueInputOption")).toBe("RAW");
    expect(await call(c, "delete_range_values", { spreadsheet: ID, range: "Sheet1!C:C" })).toEqual({
      cleared: "Sheet1!C1:C1000",
    });
    expect(await call(c, "add_sheet", { spreadsheet: ID, title: "Q1 2027" })).toEqual({
      added: { id: 7, title: "Q1 2027" },
    });
  });
});
