import { describe, expect, it } from "vitest";
import {
  accountCode,
  billLines,
  buildExport,
  csvCell,
  type ExportInvoice,
  type ExportOptions,
  fmtDate,
  MAX_BILLS_PER_FILE,
  QUICKBOOKS_HEADER,
  qbAccount,
  REGION_DEFAULTS,
  XERO_HEADER,
} from "../lib/invoice-export";

/**
 * The importers' documented columns, copied from their help pages (17 Dec 2026), so a change to our headers that
 * drops or renames one fails here:
 * - QuickBooks Online, "Import your bills": "The following columns are mandatory: Bill no., Supplier, Bill Date,
 *   Due Date, Account, Line Amount, Line Tax Code".
 *   https://quickbooks.intuit.com/learn-support/en-us/help-articles/importing-your-bills/00/261324
 * - Xero bill import template (Bills to pay > Import > download template), 25 columns in this order; the starred
 *   ones are required and the headers must not be renamed. https://central.xero.com/s/article/Import-bills
 */
const QBO_MANDATORY = ["Bill no.", "Supplier", "Bill Date", "Due Date", "Account", "Line Amount", "Line Tax Code"];
const XERO_TEMPLATE =
  "*ContactName,EmailAddress,POAddressLine1,POAddressLine2,POAddressLine3,POAddressLine4,POCity,PORegion,POPostalCode,POCountry,*InvoiceNumber,*InvoiceDate,*DueDate,InventoryItemCode,Description,*Quantity,*UnitAmount,*AccountCode,*TaxType,TaxAmount,TrackingName1,TrackingOption1,TrackingName2,TrackingOption2,Currency".split(
    ",",
  );
const XERO_REQUIRED = XERO_TEMPLATE.filter((h) => h.startsWith("*"));

const kiln: ExportInvoice = {
  id: "i1",
  filename: "scan_0413.pdf",
  supplier: "Kiln & Co Catering",
  invoiceNo: "KC-2291",
  invoiceDate: "2026-12-09",
  dueDate: "2026-12-23",
  currency: "GBP",
  subtotal: 260,
  tax: 52,
  total: 312,
  category: "Client hospitality",
  lines: [
    { description: "Lunch platters x 12", amount: 180 },
    { description: "Coffee service", amount: 45 },
    { description: "Delivery", amount: 35 },
  ],
};
const opts: ExportOptions = {
  region: "UK",
  dateFormat: "dmy",
  accounts: { "Client hospitality": "6200" },
  defaultAccount: "Expenses",
  qbAccounts: {},
  ...REGION_DEFAULTS.UK,
};
/** The dental supplies invoice from the hosted-trial review: lines printed as quantity, unit price, total. */
const dental: ExportInvoice = {
  id: "i2",
  filename: "TEST-invoice-0042.pdf",
  supplier: "Nairobi Dental Supplies Ltd",
  invoiceNo: "TEST-INV-0042",
  invoiceDate: "2026-12-10",
  dueDate: "2026-12-24",
  currency: "KES",
  subtotal: 20900,
  tax: 3344,
  total: 24244,
  category: "Office supplies",
  lines: [
    { description: "Nitrile gloves (box of 100)", quantity: 10, unitPrice: 850, amount: 8500 },
    { description: "Composite resin kit", quantity: 2, unitPrice: 6200, amount: 12400 },
  ],
};
const ke: ExportOptions = {
  region: "KE",
  dateFormat: "auto",
  accounts: {},
  defaultAccount: "429",
  qbAccounts: {},
  ...REGION_DEFAULTS.KE,
};
const cellsOf = (row: string) => row.split(",");
const parse = (s: string) => s.trimEnd().split("\r\n");

describe("accounting import files", () => {
  it("QuickBooks: one row per line, bill fields repeated, account from the category, tax spread to the cent", () => {
    const rows = parse(buildExport("quickbooks", [kiln], opts));
    expect(rows[0]).toBe(QUICKBOOKS_HEADER.join(","));
    expect(rows).toHaveLength(4);
    expect(rows[1]).toBe(
      "KC-2291,Kiln & Co Catering,09/12/2026,23/12/2026,Inferazo scan_0413.pdf,Meals and Entertainment,Lunch platters x 12,180.00,20.0% S,36.00",
    );
    const taxes = rows.slice(1).map((r) => Number(r.split(",").at(-1)));
    expect(taxes.reduce((a, b) => a + b, 0)).toBeCloseTo(52, 5);
    const amounts = rows.slice(1).map((r) => Number(r.split(",").at(-3)));
    expect(amounts.reduce((a, b) => a + b, 0) + 52).toBeCloseTo(312, 5);
  });

  it("Xero: the bill template's columns in order, quantity 1, unit amount per line", () => {
    const rows = parse(buildExport("xero", [kiln], { ...opts, dateFormat: "mdy" }));
    expect(rows[0]).toBe(XERO_HEADER.join(","));
    const cells = rows[2]!.split(",");
    const at = (h: string) => cells[XERO_HEADER.indexOf(h)];
    expect(at("*ContactName")).toBe("Kiln & Co Catering");
    expect(at("*InvoiceNumber")).toBe("KC-2291");
    expect(at("*InvoiceDate")).toBe("12/09/2026");
    expect(at("*Quantity")).toBe("1");
    expect(at("*UnitAmount")).toBe("45.00");
    expect(at("*TaxType")).toBe("20% (VAT on Expenses)");
    expect(at("*AccountCode")).toBe("6200");
    expect(at("Currency")).toBe("GBP");
    expect(cells).toHaveLength(XERO_HEADER.length);
  });

  it("plain CSV: one row per invoice; default account when the category has none", () => {
    const rows = parse(buildExport("csv", [{ ...kiln, category: "Rent" }], { ...opts, dateFormat: "iso" }));
    expect(rows).toHaveLength(2);
    expect(rows[1]).toBe(
      "Kiln & Co Catering,KC-2291,2026-12-09,2026-12-23,GBP,260.00,52.00,312.00,Rent,Expenses,scan_0413.pdf",
    );
  });

  it("no line items: one line for the subtotal; odd cents land on the last line", () => {
    expect(billLines({ ...kiln, lines: [] })).toEqual([
      { description: "Client hospitality", quantity: 1, unitPrice: 260, amount: 260, tax: 52 },
    ]);
    const l = billLines({
      ...kiln,
      tax: 0.1,
      lines: [
        { description: "a", amount: 1 },
        { description: "b", amount: 1 },
        { description: "c", amount: 1 },
      ],
    });
    expect(l.map((x) => x.tax)).toEqual([0.03, 0.03, 0.04]);
  });

  it("quotes commas and quotes, and defuses spreadsheet formulas from a supplier's name", () => {
    expect(csvCell('Smith, "Jones" & Co')).toBe('"Smith, ""Jones"" & Co"');
    expect(csvCell('=HYPERLINK("x")')).toBe('"\'=HYPERLINK(""x"")"');
    expect(csvCell("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(csvCell("-12.50")).toBe("-12.50");
    expect(csvCell(null)).toBe("");
  });

  it("dates in three formats; bad dates are left blank; at most 100 bills a file", () => {
    expect(fmtDate("2026-12-09", "dmy")).toBe("09/12/2026");
    expect(fmtDate("2026-12-09", "mdy")).toBe("12/09/2026");
    expect(fmtDate("2026-12-09", "iso")).toBe("2026-12-09");
    expect(fmtDate("9 Dec", "dmy")).toBe("");
    expect(() => buildExport("csv", new Array(MAX_BILLS_PER_FILE + 1).fill(kiln), opts)).toThrow(/100/);
  });
});

describe("import files against the importers' documented columns", () => {
  it("QuickBooks bills: every mandatory column is in the header, spelt as documented", () => {
    const header = cellsOf(parse(buildExport("quickbooks", [dental], ke))[0]!);
    for (const h of QBO_MANDATORY) expect(header).toContain(h);
    expect(header).toEqual(QUICKBOOKS_HEADER);
  });

  it("Xero bills: the template's 25 columns in its order; every required cell filled on every row", () => {
    const rows = parse(buildExport("xero", [dental, kiln], ke));
    expect(cellsOf(rows[0]!)).toEqual(XERO_TEMPLATE);
    for (const r of rows.slice(1)) {
      const c = cellsOf(r);
      for (const h of XERO_REQUIRED) expect(c[XERO_TEMPLATE.indexOf(h)], `${h} in ${r}`).not.toBe("");
    }
  });

  it("Xero: real quantity and unit price per line, quantity × unit = line amount", () => {
    const rows = parse(buildExport("xero", [dental], ke))
      .slice(1)
      .map(cellsOf);
    const at = (r: string[], h: string) => r[XERO_TEMPLATE.indexOf(h)];
    expect(rows.map((r) => [at(r, "Description"), at(r, "*Quantity"), at(r, "*UnitAmount")])).toEqual([
      ["Nitrile gloves (box of 100)", "10", "850.00"],
      ["Composite resin kit", "2", "6200.00"],
    ]);
    expect(rows.map((r) => at(r, "TaxAmount"))).toEqual(["1360.00", "1984.00"]);
  });

  it("Xero: tax type per region, the no-tax name on an untaxed bill", () => {
    const at = (s: string, h: string) => cellsOf(parse(s)[1]!)[XERO_TEMPLATE.indexOf(h)];
    expect(at(buildExport("xero", [dental], ke), "*TaxType")).toBe("Tax on Purchases");
    expect(at(buildExport("xero", [{ ...dental, tax: 0, total: 20900 }], ke), "*TaxType")).toBe("Tax Exempt");
    const au = { ...ke, region: "AU" as const, ...REGION_DEFAULTS.AU };
    expect(at(buildExport("xero", [dental], au), "*TaxType")).toBe("GST on Expenses");
  });

  it("category → account: set code, else the default chart's code for that category, else the default account", () => {
    expect(accountCode({ category: "Client hospitality" }, opts)).toBe("6200");
    expect(accountCode({ category: "Office supplies" }, ke)).toBe("461");
    expect(accountCode({ category: "Rent" }, ke)).toBe("429");
    expect(accountCode({ category: null }, ke)).toBe("429");
    expect(qbAccount({ category: "Travel" }, ke)).toBe("Travel");
    expect(qbAccount({ category: "Travel" }, { ...ke, qbAccounts: { Travel: "Travel - Local" } })).toBe(
      "Travel - Local",
    );
    expect(qbAccount({ category: "Rent" }, ke)).toBe("Uncategorised Expense");
    const row = cellsOf(parse(buildExport("xero", [dental], ke))[1]!);
    expect(row[XERO_TEMPLATE.indexOf("*AccountCode")]).toBe("461");
  });

  it("dates: Xero and QuickBooks follow the region (US month first), plain CSV is ISO", () => {
    const first = (f: "xero" | "quickbooks" | "csv", o: ExportOptions) => parse(buildExport(f, [dental], o))[1]!;
    expect(first("xero", ke)).toContain(",10/12/2026,24/12/2026,");
    expect(first("quickbooks", ke)).toContain(",10/12/2026,24/12/2026,");
    const us = { ...ke, region: "US" as const, ...REGION_DEFAULTS.US };
    expect(first("xero", us)).toContain(",12/10/2026,12/24/2026,");
    expect(first("quickbooks", us)).toContain(",12/10/2026,12/24/2026,");
    expect(first("csv", ke)).toContain(",2026-12-10,2026-12-24,");
    expect(first("xero", { ...ke, dateFormat: "iso" })).toContain(",2026-12-10,2026-12-24,");
  });

  it("QuickBooks: line total as Line Amount, quantity and unit price in the description; US leaves tax blank", () => {
    const rows = parse(buildExport("quickbooks", [dental], ke))
      .slice(1)
      .map(cellsOf);
    expect(rows[0]).toEqual([
      "TEST-INV-0042",
      "Nairobi Dental Supplies Ltd",
      "10/12/2026",
      "24/12/2026",
      "Inferazo TEST-invoice-0042.pdf",
      "Office Supplies",
      "Nitrile gloves (box of 100) (10 × 850.00)",
      "8500.00",
      "VAT 16%",
      "1360.00",
    ]);
    const us = cellsOf(parse(buildExport("quickbooks", [dental], { ...ke, region: "US", ...REGION_DEFAULTS.US }))[1]!);
    expect(us.slice(-2)).toEqual(["", ""]);
  });

  it("a discounted line keeps its quantity; the unit price is the one that multiplies out", () => {
    const l = billLines({
      ...dental,
      tax: 0,
      lines: [{ description: "Gloves", quantity: 3, unitPrice: 10, amount: 25 }],
    });
    expect(l[0]).toMatchObject({ quantity: 3, unitPrice: 8.3333, amount: 25 });
    expect(billLines({ ...dental, lines: [{ description: "Fee", amount: 20900 }] })[0]).toMatchObject({
      quantity: 1,
      unitPrice: 20900,
    });
  });
});
