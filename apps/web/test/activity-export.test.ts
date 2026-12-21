import { describe, expect, it } from "vitest";
import { cleanForwardConfig, csvCell, EXPORT_COLUMNS, exportCsvLine, exportJsonLine } from "../lib/server/activity";

const row = {
  id: "r1",
  tenantId: "t1",
  actorId: "u1",
  actorEmail: "ann@example.com",
  action: "document.upload",
  targetType: "document",
  targetId: "d1",
  detail: { filename: '=HYPERLINK("x"), "q"', size: 2048 },
  model: null,
  promptTokens: null,
  completionTokens: null,
  costUsd: null,
  promptText: null,
  createdAt: new Date("2026-12-17T10:00:00Z"),
  seq: 3,
  prevHash: "aa",
  hash: "bb",
};

describe("activity export", () => {
  it("quotes CSV cells and defuses spreadsheet formulas", () => {
    expect(csvCell("plain")).toBe("plain");
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
    expect(csvCell("=1+1")).toBe("'=1+1");
    expect(csvCell("-2")).toBe("'-2");
    expect(csvCell(null)).toBe("");
  });

  it("CSV rows carry the labels beside every raw field", () => {
    const line = exportCsvLine(row);
    expect(line.endsWith("\r\n")).toBe(true);
    expect(line).toContain("Uploaded a document");
    expect(line).toContain("Size: 2.0 KB");
    expect(line).toContain("ann@example.com");
    expect(line).not.toMatch(/,=HYPERLINK/);
    expect(EXPORT_COLUMNS).toContain("Hash");
  });

  it("JSON Lines keep every stored field under its name, plus the words", () => {
    const o = JSON.parse(exportJsonLine(row));
    expect(o).toMatchObject({
      label: "Uploaded a document",
      who: "ann@example.com",
      action: "document.upload",
      seq: 3,
      prevHash: "aa",
      hash: "bb",
      detail: { size: 2048 },
      time: "2026-12-17T10:00:00.000Z",
    });
    for (const k of [
      "actorId",
      "targetType",
      "targetId",
      "model",
      "promptTokens",
      "completionTokens",
      "costUsd",
      "promptText",
      "id",
      "tenantId",
    ])
      expect(o).toHaveProperty(k);
  });

  it("checks forwarding settings", () => {
    expect(() => cleanForwardConfig({ forwardEnabled: true }, "onprem")).toThrow(/syslog or webhook/);
    expect(() => cleanForwardConfig({ kind: "webhook", url: "http://x.example" }, "saas")).toThrow(/https/);
    expect(cleanForwardConfig({ kind: "webhook", url: "http://siem.local/h" }, "onprem").url).toBe(
      "http://siem.local/h",
    );
    expect(() => cleanForwardConfig({ kind: "syslog", host: "a b", port: 514 }, "onprem")).toThrow(/host/);
    expect(() => cleanForwardConfig({ kind: "syslog", host: "siem", port: 70000 }, "onprem")).toThrow(/port/);
    expect(
      cleanForwardConfig({ kind: "syslog", host: "siem", port: 6514, transport: "tls", facility: 4 }, "onprem"),
    ).toEqual({ forwardEnabled: false, kind: "syslog", host: "siem", port: 6514, transport: "tls", facility: 4 });
  });
});
