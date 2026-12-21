export interface InvoiceField {
  value: string | null;
  confidence: "sure" | "check" | "missing";
  note?: string;
}

export interface InvoiceRow {
  id: string;
  source: "upload" | "mail" | "files";
  filename: string;
  status: "processing" | "review" | "ready" | "approved" | "rejected" | "exported" | "failed";
  supplier: string | null;
  invoiceNo: string | null;
  invoiceDate: string | null;
  dueDate: string | null;
  currency: string | null;
  subtotal: number | null;
  tax: number | null;
  total: number | null;
  category: string | null;
  lines: { description: string; quantity?: number | null; unitPrice?: number | null; amount: number | null }[];
  exportId?: string | null;
  fields: Record<string, InvoiceField>;
  checks: { key: string; ok: boolean; note: string }[];
  duplicateOf: string | null;
  model: string | null;
  error: string | null;
  reviewedAt: string | null;
  createdAt: string;
  hasFile: boolean;
  text?: string | null;
}

export function money(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  return Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

const STATUS: Record<InvoiceRow["status"], [string, string]> = {
  processing: ["am", "Reading…"],
  review: ["am", "Needs a person to check it"],
  ready: ["ok", "All fields matched"],
  approved: ["ok", "Approved · in the next export"],
  rejected: ["rd", "Rejected"],
  exported: ["ok", "Exported to accounting"],
  failed: ["rd", "Could not be read"],
};

/** The table's Check column: the first thing a person should look at, or the status. */
/** The status alone, for the table's Status column. */
export function statusLabel(i: InvoiceRow): [string, string] {
  return STATUS[i.status];
}

/** "1 invoice needs a person to check it", "3 invoices need a person to check them". */
export function needPersonLine(n: number): string {
  if (n === 0) return "nothing is waiting for a person";
  return n === 1 ? "1 invoice needs a person to check it" : `${n} invoices need a person to check them`;
}

export function checkLine(i: InvoiceRow): [string, string] {
  if (i.status === "failed") return ["rd", i.error ? `Could not be read: ${i.error}` : STATUS.failed[1]];
  if (i.checks.some((c) => c.key === "is_invoice") && i.status !== "approved" && i.status !== "exported")
    return ["rd", i.status === "rejected" ? "Rejected · not an invoice" : "Not an invoice"];
  if (i.status !== "review") return STATUS[i.status];
  const bad = i.checks.find((c) => !c.ok);
  if (bad) return ["am", bad.note.charAt(0).toUpperCase() + bad.note.slice(1)];
  const unsure = Object.entries(i.fields).find(([, f]) => f.confidence !== "sure" && f.value !== null);
  if (unsure) return ["am", `${LABELS[unsure[0]] ?? unsure[0]} unclear: check it`];
  return STATUS.review;
}

export const LABELS: Record<string, string> = {
  supplier: "Supplier",
  invoiceNo: "Invoice no.",
  invoiceDate: "Date",
  dueDate: "Due",
  currency: "Currency",
  subtotal: "Subtotal",
  tax: "Tax",
  total: "Total",
  category: "Category",
};
