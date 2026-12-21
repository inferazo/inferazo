import { describe, expect, it } from "vitest";
import { CATALOG_VERSION, INVOICE_PACKS, installOrder, PACKS, packById, SAMPLE_INVOICE } from "../lib/packs";
import { checkInvoice, extractInvoice, INVOICE_SYSTEM } from "../lib/server/invoice-extract";

describe("pack catalog", () => {
  it("has the core packs and the clinic, law and accounting industry packs, with unique ids and versions", () => {
    expect(CATALOG_VERSION).toMatch(/^\d{4}\.\d{2}$/);
    const ids = PACKS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ["docqa", "invoices", "scribe", "email", "clinic", "law", "accounting"]) expect(ids).toContain(id);
    for (const p of PACKS) {
      expect(p.version).toMatch(/^\d+\.\d+\.\d+$/);
      for (const i of p.includes) expect(packById(i), `${p.id} includes ${i}`).toBeDefined();
      for (const b of p.bots) expect(b.needsApproval).toEqual(expect.arrayContaining(["send", "delete"]));
    }
    expect(PACKS.filter((p) => p.kind === "industry").map((p) => p.id)).toEqual(["clinic", "law", "accounting"]);
  });

  it("installs dependencies first, without repeats; scribe is available (M4 is built)", () => {
    expect(installOrder("accounting").map((p) => p.id)).toEqual(["invoices", "docqa", "email", "accounting"]);
    expect(installOrder("nope")).toEqual([]);
    expect(packById("scribe")?.unavailable).toBeUndefined();
    expect(INVOICE_PACKS.every((id) => packById(id))).toBe(true);
  });

  it("packs that see patient or client text keep question text out of the activity log", () => {
    expect(packById("clinic")?.settings.logPromptText).toBe(false);
    expect(packById("law")?.settings.logPromptText).toBe(false);
  });

  it("every accounting category has an account code", () => {
    const s = packById("accounting")!.settings;
    for (const c of s.invoiceCategories!) expect(s.invoiceAccounts![c], c).toMatch(/^\d{4}$/);
  });
});

describe("the install check's sample invoice", () => {
  it("adds up, so a correct reading passes every arithmetic check", async () => {
    const answer = JSON.stringify({
      is_invoice: true,
      supplier: "Kiln & Co Catering",
      invoice_no: "KC-2291",
      invoice_date: "2026-12-09",
      due_date: "2026-12-23",
      currency: "GBP",
      lines: [
        { description: "Lunch platters x 12", amount: 180 },
        { description: "Coffee service", amount: 45 },
        { description: "Delivery", amount: 35 },
      ],
      subtotal: 260,
      tax: 52,
      total: 312,
      unsure: [],
    });
    let sys = "";
    let user = "";
    const r = await extractInvoice(async (s, u) => {
      sys = s;
      user = u;
      return answer;
    }, SAMPLE_INVOICE.text);
    expect(sys).toBe(INVOICE_SYSTEM);
    expect(user).toContain("KC-2291");
    expect(r.needsPerson).toBe(false);
    expect(r.x.total).toBe(SAMPLE_INVOICE.expect.total);
    expect(checkInvoice(r.x).every((c) => c.ok)).toBe(true);
  });

  it("a misread tax fails the check and goes to a person", async () => {
    const r = await extractInvoice(
      async () =>
        JSON.stringify({
          is_invoice: true,
          supplier: "Kiln",
          invoice_no: "KC-2291",
          invoice_date: "2026-12-09",
          lines: [],
          subtotal: 260,
          tax: 32,
          total: 312,
          unsure: ["tax"],
        }),
      SAMPLE_INVOICE.text,
    );
    expect(r.needsPerson).toBe(true);
    expect(r.fields.tax?.confidence).toBe("check");
  });
});
