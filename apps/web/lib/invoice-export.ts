/**
 * Accounting import files from approved invoices. Nothing is paid or posted from Inferazo: the office imports
 * the file into its accounting software, where a person reviews it again.
 *
 * Column layouts (checked 17 Dec 2026):
 * - QuickBooks Online "Import bills": one row per bill line with the bill number, supplier and dates repeated.
 *   Mandatory: Bill no., Supplier, Bill Date, Due Date, Account, Line Amount, Line Tax Code (tax columns only when
 *   tax is on). Account-based lines only: "Item details section is not imported", so there is no quantity or unit
 *   price column; we put "10 × 850.00" in the line description and the line total in Line Amount. At most 100 bills
 *   per file. Sources: https://quickbooks.intuit.com/learn-support/en-us/help-articles/importing-your-bills/00/261324
 *   and https://quickbooks.intuit.com/learn-support/en-uk/help-article/import-transactions/import-bills-quickbooks-online/L4Q6QWsRw_GB_en_GB
 * - Xero "Import bills" template (Business > Bills to pay > Import): one row per line; required *ContactName,
 *   *InvoiceNumber, *InvoiceDate, *DueDate, *Quantity, *UnitAmount, *AccountCode, *TaxType. Header names must not be
 *   changed; *TaxType must match a tax rate name in the organisation. Sources: Xero Central "Import bills and credit
 *   notes" (https://central.xero.com/s/article/Import-bills), template reproduced in
 *   https://success.procurify.com/en/articles/9002108-how-to-create-a-procurify-template-for-export-to-xero
 * - Plain CSV: one row per invoice with every field, for other software or a spreadsheet.
 */
export type ExportFormat = "quickbooks" | "xero" | "csv";
export type DateFormat = "dmy" | "mdy" | "iso";
/** Where the office's accounting organisation is set up; picks date order, tax names and account names. */
export type Region = "KE" | "UK" | "US" | "AU" | "NZ" | "other";
export const REGIONS: { id: Region; label: string }[] = [
  { id: "KE", label: "Kenya" },
  { id: "UK", label: "United Kingdom" },
  { id: "US", label: "United States" },
  { id: "AU", label: "Australia" },
  { id: "NZ", label: "New Zealand" },
  { id: "other", label: "Another country" },
];

export interface ExportLine {
  description: string;
  quantity?: number | null;
  unitPrice?: number | null;
  amount: number | null;
}

export interface ExportInvoice {
  id: string;
  filename: string;
  supplier: string | null;
  invoiceNo: string | null;
  invoiceDate: string | null;
  dueDate: string | null;
  currency: string | null;
  subtotal: number | null;
  tax: number | null;
  total: number | null;
  category: string | null;
  lines: ExportLine[];
}

export interface ExportOptions {
  region: Region;
  /** "auto" (default): the order each importer expects for the region, see exportDateFormat. */
  dateFormat?: DateFormat | "auto";
  /** Account code per category (Xero *AccountCode and the plain CSV); falls back to defaultAccount. */
  accounts: Record<string, string>;
  defaultAccount: string;
  /** QuickBooks Online "Account" per category: the account's name as it appears in QuickBooks. */
  qbAccounts: Record<string, string>;
  qbDefaultAccount: string;
  /** Xero *TaxType: the tax rate's display name in the Xero organisation; one for taxed bills, one for no tax. */
  xeroTaxType: string;
  xeroZeroTaxType: string;
  /** QuickBooks "Line Tax Code": the tax code's name in QuickBooks; blank where the file needs none (US). */
  qbTaxCode: string;
  qbZeroTaxCode: string;
}

/**
 * Per-region defaults. Tax names are the default (system) tax rates a new organisation starts with; they must match
 * the organisation's own tax rate names exactly, so the Invoices settings page lets an admin change them.
 *
 * Xero *TaxType takes the tax rate's display name. The underlying Xero tax type codes (Accounting API, TaxType enum,
 * https://raw.githubusercontent.com/XeroAPI/Xero-OpenAPI/master/xero_accounting.yaml and
 * https://developer.xero.com/documentation/api/accounting/types#tax-types) are, for purchases:
 *   UK   INPUT2 = "20% (VAT on Expenses)", NONE = "No VAT"
 *   AU   INPUT = "GST on Expenses", EXEMPTEXPENSES = "GST Free Expenses"
 *   NZ   INPUT2 = "15% GST on Expenses", NONE = "No GST"
 *   KE, US and other countries (Xero's global edition) INPUT = "Tax on Purchases", NONE = "Tax Exempt"
 * QuickBooks Online codes differ per country edition; the US edition does not put sales tax on bills, so the
 * column is left blank there (Intuit: "If sales tax is off, sales tax codes and amounts aren't required").
 *
 * Accounts: Xero codes are from Xero's default chart of accounts (420 Entertainment, 429 General Expenses,
 * 445 Light, Power, Heating, 461 Printing & Stationery, 485 Subscriptions, 493 Travel - National); QuickBooks
 * names are from its default chart. Both must exist in the organisation before import (Intuit: "Line item
 * accounts must already exist in QuickBooks Online").
 */
export const REGION_DEFAULTS: Record<
  Region,
  Pick<ExportOptions, "xeroTaxType" | "xeroZeroTaxType" | "qbTaxCode" | "qbZeroTaxCode" | "qbDefaultAccount">
> = {
  UK: {
    xeroTaxType: "20% (VAT on Expenses)",
    xeroZeroTaxType: "No VAT",
    qbTaxCode: "20.0% S",
    qbZeroTaxCode: "No VAT",
    qbDefaultAccount: "Uncategorised Expense",
  },
  KE: {
    xeroTaxType: "Tax on Purchases",
    xeroZeroTaxType: "Tax Exempt",
    qbTaxCode: "VAT 16%",
    qbZeroTaxCode: "Exempt",
    qbDefaultAccount: "Uncategorised Expense",
  },
  US: {
    xeroTaxType: "Tax on Purchases",
    xeroZeroTaxType: "Tax Exempt",
    qbTaxCode: "",
    qbZeroTaxCode: "",
    qbDefaultAccount: "Uncategorized Expense",
  },
  AU: {
    xeroTaxType: "GST on Expenses",
    xeroZeroTaxType: "GST Free Expenses",
    qbTaxCode: "GST",
    qbZeroTaxCode: "GST free",
    qbDefaultAccount: "Uncategorised Expense",
  },
  NZ: {
    xeroTaxType: "15% GST on Expenses",
    xeroZeroTaxType: "No GST",
    qbTaxCode: "15% GST",
    qbZeroTaxCode: "No GST",
    qbDefaultAccount: "Uncategorised Expense",
  },
  other: {
    xeroTaxType: "Tax on Purchases",
    xeroZeroTaxType: "Tax Exempt",
    qbTaxCode: "",
    qbZeroTaxCode: "",
    qbDefaultAccount: "Uncategorised Expense",
  },
};

/** Default category -> account, for the default categories (Xero default chart codes; QuickBooks default names). */
export const DEFAULT_ACCOUNTS: Record<string, { xero: string; quickbooks: string }> = {
  "Office supplies": { xero: "461", quickbooks: "Office Supplies" },
  "Client hospitality": { xero: "420", quickbooks: "Meals and Entertainment" },
  Utilities: { xero: "445", quickbooks: "Utilities" },
  Travel: { xero: "493", quickbooks: "Travel" },
  "Software and subscriptions": { xero: "485", quickbooks: "Software and Subscriptions" },
};
export const DEFAULT_ACCOUNT_CODE = "429";

/**
 * The date order each importer reads, per region (unless the admin set one):
 * - Xero reads import dates in the organisation's regional format: MM/DD/YYYY for a US organisation,
 *   DD/MM/YYYY elsewhere (UK, KE, AU, NZ). Template guidance: one numeric format, four-digit years.
 * - QuickBooks Online asks for the file's date format while mapping columns ("select the date format your file
 *   uses, such as D/M/YYYY"); we write the region's usual order and the page says which one to pick.
 *   https://quickbooks.intuit.com/learn-support/en-us/help-articles/importing-your-bills/00/261324
 * - Plain CSV: ISO 8601 (YYYY-MM-DD), which no reader can take the wrong way round.
 */
export function exportDateFormat(format: ExportFormat, region: Region, set?: DateFormat | "auto"): DateFormat {
  if (set && set !== "auto") return set;
  if (format === "csv") return "iso";
  return region === "US" ? "mdy" : "dmy";
}

export const DATE_FORMAT_LABEL: Record<DateFormat, string> = {
  dmy: "DD/MM/YYYY",
  mdy: "MM/DD/YYYY",
  iso: "YYYY-MM-DD",
};

export const MAX_BILLS_PER_FILE = 100;

export const QUICKBOOKS_HEADER = [
  "Bill no.",
  "Supplier",
  "Bill Date",
  "Due Date",
  "Memo",
  "Account",
  "Line Description",
  "Line Amount",
  "Line Tax Code",
  "Line Tax Amount",
];

export const XERO_HEADER = [
  "*ContactName",
  "EmailAddress",
  "POAddressLine1",
  "POAddressLine2",
  "POAddressLine3",
  "POAddressLine4",
  "POCity",
  "PORegion",
  "POPostalCode",
  "POCountry",
  "*InvoiceNumber",
  "*InvoiceDate",
  "*DueDate",
  "InventoryItemCode",
  "Description",
  "*Quantity",
  "*UnitAmount",
  "*AccountCode",
  "*TaxType",
  "TaxAmount",
  "TrackingName1",
  "TrackingOption1",
  "TrackingName2",
  "TrackingOption2",
  "Currency",
];

export const PLAIN_HEADER = [
  "Supplier",
  "Invoice no.",
  "Invoice date",
  "Due date",
  "Currency",
  "Subtotal",
  "Tax",
  "Total",
  "Category",
  "Account",
  "File",
];

/** RFC 4180 quoting, plus a leading quote for cells a spreadsheet would run as a formula. */
export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csv(rows: unknown[][]): string {
  return `${rows.map((r) => r.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

export function fmtDate(iso: string | null, f: DateFormat): string {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return "";
  const [y, m, d] = iso.split("-");
  return f === "iso" ? iso : f === "dmy" ? `${d}/${m}/${y}` : `${m}/${d}/${y}`;
}

const money = (n: number | null) => (n === null ? "" : n.toFixed(2));

/** Quantity as text: no trailing zeros ("10", "2.5"). */
const qtyText = (n: number) => String(Math.round(n * 10_000) / 10_000);
/** Unit price with 2 decimals, or up to 4 when the price needs them (Xero takes 4 decimal places). */
const unitText = (n: number) => {
  const r = Math.round(n * 10_000) / 10_000;
  return Math.abs(r * 100 - Math.round(r * 100)) < 1e-6 ? r.toFixed(2) : String(r);
};

export interface BillLine {
  description: string;
  quantity: number;
  /** Unit price before tax; quantity × unitPrice = amount (to the cent). */
  unitPrice: number;
  amount: number;
  tax: number;
}

/**
 * Bill lines with the quantity and unit price read from the invoice, and tax spread over them in proportion (cents
 * left over go on the last line), so the lines plus their tax add up to the invoice total. A line printed with only
 * an amount is quantity 1 at that amount. No line items: one line for the subtotal.
 */
export function billLines(i: ExportInvoice): BillLine[] {
  const tax = i.tax ?? 0;
  const base =
    i.lines.length && i.lines.every((l) => l.amount !== null)
      ? i.lines.map((l) => {
          const amount = l.amount as number;
          const q = l.quantity && l.quantity > 0 ? l.quantity : null;
          if (!q) return { description: l.description, quantity: 1, unitPrice: amount, amount };
          const printed = l.unitPrice ?? null;
          // Use the printed unit price when it multiplies out to the line total; otherwise (a discount, rounding
          // on the invoice) the unit price that does, so Xero's quantity × unit amount still equals the line.
          const unit =
            printed !== null && Math.abs(q * printed - amount) <= 0.011
              ? printed
              : Math.round((amount / q) * 10_000) / 10_000;
          return { description: l.description, quantity: q, unitPrice: unit, amount };
        })
      : [
          {
            description: i.category ?? i.supplier ?? "Invoice",
            quantity: 1,
            unitPrice: i.subtotal ?? (i.total !== null ? i.total - tax : 0),
            amount: i.subtotal ?? (i.total !== null ? i.total - tax : 0),
          },
        ];
  const sum = base.reduce((s, l) => s + l.amount, 0);
  let left = Math.round(tax * 100);
  return base.map((l, n) => {
    const share = n === base.length - 1 ? left : sum ? Math.round((tax * 100 * l.amount) / sum) : 0;
    left -= share;
    return { ...l, tax: share / 100 };
  });
}

/** Account code (Xero, plain CSV) for the invoice's category. */
export function accountCode(i: Pick<ExportInvoice, "category">, o: ExportOptions): string {
  return (i.category && (o.accounts[i.category] || DEFAULT_ACCOUNTS[i.category]?.xero)) || o.defaultAccount;
}

/** QuickBooks account name for the invoice's category. */
export function qbAccount(i: Pick<ExportInvoice, "category">, o: ExportOptions): string {
  return (i.category && (o.qbAccounts[i.category] || DEFAULT_ACCOUNTS[i.category]?.quickbooks)) || o.qbDefaultAccount;
}

const taxed = (i: ExportInvoice) => (i.tax ?? 0) > 0;

export function buildExport(format: ExportFormat, invoices: ExportInvoice[], o: ExportOptions): string {
  if (invoices.length > MAX_BILLS_PER_FILE) throw new Error(`At most ${MAX_BILLS_PER_FILE} invoices per file`);
  const df = exportDateFormat(format, o.region, o.dateFormat);
  if (format === "csv") {
    return csv([
      PLAIN_HEADER,
      ...invoices.map((i) => [
        i.supplier,
        i.invoiceNo,
        fmtDate(i.invoiceDate, df),
        fmtDate(i.dueDate, df),
        i.currency,
        money(i.subtotal),
        money(i.tax),
        money(i.total),
        i.category,
        accountCode(i, o),
        i.filename,
      ]),
    ]);
  }
  if (format === "quickbooks") {
    return csv([
      QUICKBOOKS_HEADER,
      ...invoices.flatMap((i) => {
        const code = taxed(i) ? o.qbTaxCode : o.qbZeroTaxCode;
        return billLines(i).map((l) => [
          i.invoiceNo,
          i.supplier,
          fmtDate(i.invoiceDate, df),
          fmtDate(i.dueDate ?? i.invoiceDate, df),
          `Inferazo ${i.filename}`,
          qbAccount(i, o),
          l.quantity === 1 && l.unitPrice === l.amount
            ? l.description
            : `${l.description} (${qtyText(l.quantity)} × ${unitText(l.unitPrice)})`,
          money(l.amount),
          code,
          code ? money(l.tax) : "",
        ]);
      }),
    ]);
  }
  return csv([
    XERO_HEADER,
    ...invoices.flatMap((i) =>
      billLines(i).map((l) => {
        const row: unknown[] = new Array(XERO_HEADER.length).fill("");
        const set = (h: string, v: unknown) => {
          row[XERO_HEADER.indexOf(h)] = v;
        };
        set("*ContactName", i.supplier);
        set("*InvoiceNumber", i.invoiceNo);
        set("*InvoiceDate", fmtDate(i.invoiceDate, df));
        set("*DueDate", fmtDate(i.dueDate ?? i.invoiceDate, df));
        set("Description", l.description);
        set("*Quantity", qtyText(l.quantity));
        set("*UnitAmount", unitText(l.unitPrice));
        set("*AccountCode", accountCode(i, o));
        set("*TaxType", taxed(i) ? o.xeroTaxType : o.xeroZeroTaxType);
        set("TaxAmount", money(l.tax));
        set("Currency", i.currency);
        return row;
      }),
    ),
  ]);
}
