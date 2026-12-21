import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { sqliteAppend, sqliteBuild, sqliteQuery } from "../src/sqlite";

const dir = mkdtempSync(path.join(os.tmpdir(), "iz-append-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("sqliteAppend (a live page's form)", () => {
  it("adds one row with bound values and refuses unknown tables and columns", { timeout: 30_000 }, async () => {
    const file = path.join(dir, "form.sqlite");
    await sqliteBuild(file, [
      {
        name: "suppliers",
        columns: [
          { name: "name", type: "TEXT" },
          { name: "amount", type: "REAL" },
        ],
        rows: [],
      },
    ]);
    await sqliteAppend(file, "suppliers", { name: "Fixture'); DROP TABLE suppliers;--", amount: 12.5 });
    const r = await sqliteQuery(file, "select name, amount from suppliers");
    expect(r.rows).toEqual([["Fixture'); DROP TABLE suppliers;--", 12.5]]);
    await expect(sqliteAppend(file, "nope", { name: "x" })).rejects.toThrow(/not in this file/);
    await expect(sqliteAppend(file, "suppliers", { evil: "x" })).rejects.toThrow(/no column evil/);
  });
});
