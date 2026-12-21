import { readFileSync } from "node:fs";
import path from "node:path";
import { pageSearchText, parseDocument } from "@inferazo/rag";
import { describe, expect, it } from "vitest";
import { T } from "./env";
import { FIX } from "./helpers";

const parse = (f: string) => parseDocument(T.parser, f, readFileSync(path.join(FIX, f)));

describe("parser service round-trip (docker)", () => {
  it("PDF text layer via pdfplumber", async () => {
    const r = await parse("lease.pdf");
    expect(r.pages[0]?.engine).toBe("pdfplumber");
    expect(r.pages[0]?.text).toContain("Notice period: 90 days written notice");
  });

  it("DOCX paragraphs and tables via python-docx", async () => {
    const r = await parse("policy.docx");
    expect(r.pages[0]?.tables).toEqual([
      [
        ["Item", "Limit"],
        ["Hotel", "180"],
      ],
    ]);
    expect(pageSearchText(r.pages[0] as never)).toContain("Hotel | 180");
  });

  it("image OCR via Indra Tiny", async () => {
    const r = await parse("invoice.png");
    expect(r.pages[0]?.engine).toBe("indra-tiny");
    expect(r.pages[0]?.text.replace(/\s/g, "")).toContain("KC-2291");
  });

  it("scanned PDF page falls back to OCR", async () => {
    const r = await parse("scanned.pdf");
    expect(r.pages[0]?.engine).toBe("indra-tiny");
    expect(r.pages[0]?.text).toContain("312.00");
  });

  it("rejects unsupported files with 415", async () => {
    await expect(parseDocument(T.parser, "x.exe", new Uint8Array([77, 90, 0, 0]))).rejects.toMatchObject({
      status: 415,
    });
  });
});
