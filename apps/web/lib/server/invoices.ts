import { invoiceExportKey, invoiceKey, loadConfig } from "@inferazo/core";
import {
  connectors,
  type InvoiceField,
  invoiceExports,
  invoices,
  logActivity,
  packInstalls,
  type Tx,
  withTenant,
} from "@inferazo/db";
import { builtinKind, GatewayError } from "@inferazo/gateway";
import type { ChatResult } from "@inferazo/models";
import { pageSearchText, parseDocument } from "@inferazo/rag";
import { and, desc, eq, inArray, lt, ne, sql } from "drizzle-orm";
import {
  buildExport,
  type DateFormat,
  DEFAULT_ACCOUNT_CODE,
  type ExportFormat,
  type ExportInvoice,
  type ExportOptions,
  REGION_DEFAULTS,
  REGIONS,
  type Region,
} from "../invoice-export";
import { INVOICE_PACKS } from "../packs";
import type { TenantContext } from "./context";
import { safeFilename } from "./documents";
import { getFeature } from "./features";
import { gw, userPrincipal } from "./gateway";
import { HttpError } from "./http";
import {
  checkInvoice,
  type ExtractedInvoice,
  extractInvoice,
  fieldConfidence,
  type InvoiceCheck,
} from "./invoice-extract";
import { callChain, resolveModelChain, type Use } from "./models";
import { db, files } from "./services";
import { assertTrialActive, getSettings } from "./tenants";

/**
 * Invoices pack (S.invoice, S.invoicedetail). A file comes in (upload, a mailbox attachment or a file in a
 * connected folder, both read through the MCP gateway as the signed-in person), is stored under
 * tenants/<id>/invoices/<id>, read by the parser service (OCR for scans), and its fields are extracted by the
 * configured model and checked. Anything uncertain waits for a person. Approved invoices go into an
 * accounting import file; nothing is paid or posted from here.
 */
export const MAX_INVOICE_BYTES = 20 * 1024 * 1024;
export const INVOICE_FILES = /\.(pdf|png|jpe?g|tiff?|webp|bmp|txt)$/i;

export interface InvoiceSettings {
  categories: string[];
  region: Region;
  /** Account code per category for Xero and the plain CSV (Settings: Invoices). */
  accounts: Record<string, string>;
  defaultAccount: string;
  /** QuickBooks Online account name per category. */
  qbAccounts: Record<string, string>;
  qbDefaultAccount: string;
  xeroTaxType: string;
  xeroZeroTaxType: string;
  qbTaxCode: string;
  qbZeroTaxCode: string;
  /** "auto": what each importer expects for the region (lib/invoice-export.ts exportDateFormat). */
  dateFormat: DateFormat | "auto";
}

const BASE = {
  categories: ["Office supplies", "Client hospitality", "Utilities", "Travel", "Software and subscriptions"],
  region: "KE" as Region,
  accounts: {},
  defaultAccount: DEFAULT_ACCOUNT_CODE,
  qbAccounts: {},
  dateFormat: "auto" as const,
};

/** Saved settings over the region's defaults. A tax code saved before release 2 (`taxCode`) applies to both files. */
export async function invoiceSettings(tx: Tx, tenantId: string): Promise<InvoiceSettings> {
  const f = await getFeature<Partial<InvoiceSettings> & { taxCode?: string }>(tx, tenantId, "invoices");
  const saved = { ...(f.config as Partial<InvoiceSettings> & { taxCode?: string }) };
  const region = REGIONS.some((r) => r.id === saved.region) ? (saved.region as Region) : BASE.region;
  const legacy = saved.taxCode?.trim();
  delete saved.taxCode;
  return {
    ...BASE,
    ...REGION_DEFAULTS[region],
    ...(legacy ? { xeroTaxType: legacy, qbTaxCode: legacy } : {}),
    ...saved,
    region,
  } as InvoiceSettings;
}

export function exportOptions(s: InvoiceSettings): ExportOptions {
  return {
    region: s.region,
    dateFormat: s.dateFormat,
    accounts: s.accounts,
    defaultAccount: s.defaultAccount,
    qbAccounts: s.qbAccounts,
    qbDefaultAccount: s.qbDefaultAccount,
    xeroTaxType: s.xeroTaxType,
    xeroZeroTaxType: s.xeroZeroTaxType,
    qbTaxCode: s.qbTaxCode,
    qbZeroTaxCode: s.qbZeroTaxCode,
  };
}

export async function invoicesPackOn(tx: Tx, tenantId: string): Promise<boolean> {
  const rows = await tx
    .select({ id: packInstalls.packId })
    .from(packInstalls)
    .where(and(eq(packInstalls.tenantId, tenantId), inArray(packInstalls.packId, INVOICE_PACKS)));
  return rows.length > 0;
}

async function requirePack(ctx: TenantContext) {
  const on = await withTenant(db(), ctx.tenantId, (tx) => invoicesPackOn(tx, ctx.tenantId));
  if (!on) throw new HttpError(409, "Switch on the Invoice extraction pack first", "pack_not_installed");
}

/** One model call for a pack, metered in saas (ZDR, under the cap), logged with tokens and cost. */
export async function callModel(
  ctx: Pick<TenantContext, "tenantId" | "userId" | "email">,
  use: Use,
  system: string,
  user: string,
  maxTokens: number,
  opts: { noThinking?: boolean } = {},
): Promise<string> {
  return (await callModelFull(ctx, use, system, user, maxTokens, opts)).text;
}

export async function callModelFull(
  ctx: Pick<TenantContext, "tenantId" | "userId" | "email">,
  use: Use,
  system: string,
  user: string,
  maxTokens: number,
  opts: { noThinking?: boolean } = {},
): Promise<{ text: string; model: string }> {
  const settings = await withTenant(db(), ctx.tenantId, (tx) => getSettings(tx, ctx.tenantId));
  assertTrialActive(settings);
  // The use's model, then its backups (Model sources) on a timeout, server error, rate limit or empty answer.
  const chain = await withTenant(db(), ctx.tenantId, (tx) => resolveModelChain(tx, ctx.tenantId, settings, use));
  const req = {
    messages: [
      { role: "system" as const, content: system },
      { role: "user" as const, content: user },
    ],
    maxTokens,
    temperature: 0,
    noThinking: opts.noThinking,
  };
  const result: ChatResult = (await callChain(ctx.tenantId, chain, req, { userId: ctx.userId })).result;
  await withTenant(db(), ctx.tenantId, (tx) =>
    logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "model.call",
      targetType: use,
      detail: { use, provider: result.provider ?? null },
      model: result.model,
      promptTokens: result.usage.promptTokens,
      completionTokens: result.usage.completionTokens,
      costUsd: result.usage.costUsd ?? 0,
    }),
  );
  return { text: result.text, model: result.model };
}

type Row = typeof invoices.$inferSelect;

function publicInvoice(r: Row) {
  const { storageKey: _k, text: _t, ...rest } = r;
  return { ...rest, hasFile: !!r.storageKey };
}

const one = async (tx: Tx, tenantId: string, id: string) => {
  const [r] = await tx
    .select()
    .from(invoices)
    .where(and(eq(invoices.tenantId, tenantId), eq(invoices.id, id)));
  if (!r) throw new HttpError(404, "Not found");
  return r;
};

/** Earlier invoices of the same supplier: how many, and the category a person last gave one. */
async function supplierHistory(tx: Tx, tenantId: string, supplier: string | null, exceptId: string) {
  if (!supplier) return { count: 0, category: null as string | null };
  const rows = await tx
    .select({ category: invoices.category, status: invoices.status })
    .from(invoices)
    .where(
      and(
        eq(invoices.tenantId, tenantId),
        ne(invoices.id, exceptId),
        sql`lower(${invoices.supplier}) = lower(${supplier})`,
        inArray(invoices.status, ["approved", "exported", "review", "ready"]),
      ),
    )
    .orderBy(desc(invoices.createdAt));
  const reviewed = rows.find((r) => (r.status === "approved" || r.status === "exported") && r.category);
  return { count: rows.length, category: reviewed?.category ?? null };
}

/** An earlier invoice (created before this one, not rejected) with the same supplier and number. */
async function findDuplicate(
  tx: Tx,
  tenantId: string,
  x: { supplier: string | null; invoiceNo: string | null },
  id: string,
  before: Date,
) {
  if (!x.supplier || !x.invoiceNo) return null;
  const [d] = await tx
    .select({ id: invoices.id })
    .from(invoices)
    .where(
      and(
        eq(invoices.tenantId, tenantId),
        ne(invoices.id, id),
        ne(invoices.status, "rejected"),
        lt(invoices.createdAt, before),
        sql`lower(${invoices.supplier}) = lower(${x.supplier})`,
        sql`lower(${invoices.invoiceNo}) = lower(${x.invoiceNo})`,
      ),
    )
    .limit(1);
  return d?.id ?? null;
}

/** Fields + checks + duplicate + category for a row's current values; decides review vs ready. */
async function assess(
  tx: Tx,
  tenantId: string,
  id: string,
  x: ExtractedInvoice,
  fields: Record<string, InvoiceField>,
  createdAt: Date,
) {
  const checks: InvoiceCheck[] = x.isInvoice
    ? checkInvoice(x)
    : [{ key: "is_invoice", ok: false, note: "not an invoice" }];
  const duplicateOf = x.isInvoice ? await findDuplicate(tx, tenantId, x, id, createdAt) : null;
  checks.push({
    key: "duplicate",
    ok: !duplicateOf,
    note: duplicateOf ? "the same supplier and invoice number came in before" : "no earlier invoice with this number",
  });
  const hist = await supplierHistory(tx, tenantId, x.supplier, id);
  if (x.supplier) {
    fields.supplier = {
      ...(fields.supplier ?? { value: x.supplier, confidence: "sure" }),
      note: hist.count ? `known supplier, ${hist.count} earlier invoice${hist.count === 1 ? "" : "s"}` : "new supplier",
    };
  }
  const needsPerson =
    !x.isInvoice ||
    checks.some((c) => !c.ok) ||
    Object.values(fields).some((f) => f.confidence !== "sure" && f.value !== null);
  return { checks, duplicateOf, hist, status: needsPerson ? "review" : "ready" };
}

/** Store, parse, extract and check one invoice file. */
export async function ingestInvoice(
  ctx: TenantContext,
  f: { filename: string; bytes: Uint8Array; mime?: string; source: "upload" | "mail" | "files"; sourceRef?: string },
) {
  await requirePack(ctx);
  if (f.bytes.byteLength === 0) throw new HttpError(400, "The file is empty");
  if (f.bytes.byteLength > MAX_INVOICE_BYTES) throw new HttpError(413, "Invoice files up to 20 MB");
  const filename = safeFilename(f.filename);
  if (!INVOICE_FILES.test(filename)) throw new HttpError(415, "Send a PDF, a picture or scan, or a text file");
  const id = crypto.randomUUID();
  const key = invoiceKey(ctx.tenantId, id);
  await files().put(ctx.tenantId, key, f.bytes);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx.insert(invoices).values({
      id,
      tenantId: ctx.tenantId,
      source: f.source,
      sourceRef: f.sourceRef ?? null,
      filename,
      storageKey: key,
      mime: f.mime || "application/octet-stream",
      status: "processing",
      createdBy: ctx.userId,
    });
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "invoice.add",
      targetType: "invoice",
      targetId: id,
      detail: { filename, source: f.source, size: f.bytes.byteLength },
    });
  });

  try {
    const parsed = await parseDocument(loadConfig().parserUrl, filename, f.bytes);
    const text = parsed.pages
      .map((p) => pageSearchText(p))
      .join("\n\n")
      .trim();
    if (!text) throw new Error("No text could be read from the file");
    let model = "";
    const ex = await extractInvoice(async (system, user) => {
      const out = await callModelFull(ctx, "invoices", system, user, 1200, { noThinking: true });
      model = out.model;
      return out.text;
    }, text);
    await withTenant(db(), ctx.tenantId, async (tx) => {
      const fields = { ...ex.fields };
      const row = await one(tx, ctx.tenantId, id);
      const a = await assess(tx, ctx.tenantId, id, ex.x, fields, row.createdAt);
      if (a.hist.category) {
        fields.category = {
          value: a.hist.category,
          confidence: "sure",
          note: "suggested from this supplier's past invoices",
        };
      }
      await tx
        .update(invoices)
        .set({
          status: a.status,
          supplier: ex.x.supplier,
          invoiceNo: ex.x.invoiceNo,
          invoiceDate: ex.x.invoiceDate,
          dueDate: ex.x.dueDate,
          currency: ex.x.currency,
          subtotal: ex.x.subtotal,
          tax: ex.x.tax,
          total: ex.x.total,
          category: a.hist.category,
          lines: ex.x.lines,
          fields,
          checks: a.checks,
          duplicateOf: a.duplicateOf,
          text: text.slice(0, 100_000),
          model: model || null,
        })
        .where(and(eq(invoices.tenantId, ctx.tenantId), eq(invoices.id, id)));
    });
    ctx.log.info("invoice read", { invoice_id: id });
  } catch (e) {
    // Refusals (trial over, spend cap, model not allowed) go back to the caller as they are.
    if (e instanceof HttpError || (e as Error).name === "SpendCapReachedError") {
      await markFailed(ctx, id, (e as Error).message.slice(0, 300));
      throw e;
    }
    const msg = (e as Error).message.slice(0, 300);
    await markFailed(ctx, id, msg);
    ctx.log.warn("invoice failed", { invoice_id: id, error: msg });
  }
  return getInvoice(ctx, id);
}

async function markFailed(ctx: TenantContext, id: string, error: string) {
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .update(invoices)
      .set({ status: "failed", error })
      .where(and(eq(invoices.tenantId, ctx.tenantId), eq(invoices.id, id))),
  );
}

export async function listInvoices(ctx: TenantContext) {
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const enabled = await invoicesPackOn(tx, ctx.tenantId);
    const rows = await tx
      .select()
      .from(invoices)
      .where(eq(invoices.tenantId, ctx.tenantId))
      .orderBy(desc(invoices.createdAt))
      .limit(500);
    const since = new Date();
    since.setHours(0, 0, 0, 0);
    const today = rows.filter((r) => r.createdAt >= since);
    const settings = await invoiceSettings(tx, ctx.tenantId);
    return {
      enabled,
      settings: { categories: settings.categories, dateFormat: settings.dateFormat, region: settings.region },
      counts: {
        needPerson: rows.filter((r) => r.status === "review").length,
        processedToday: today.length,
        exportedToday: today.filter((r) => r.status === "exported").length,
        approved: rows.filter((r) => r.status === "approved").length,
        exported: rows.filter((r) => r.status === "exported").length,
      },
      invoices: rows.map(publicInvoice),
    };
  });
}

export async function getInvoice(ctx: TenantContext, id: string) {
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const r = await one(tx, ctx.tenantId, id);
    const queue = await tx
      .select({ id: invoices.id })
      .from(invoices)
      .where(and(eq(invoices.tenantId, ctx.tenantId), eq(invoices.status, "review")))
      .orderBy(invoices.createdAt);
    const pos = queue.findIndex((q) => q.id === id);
    const settings = await invoiceSettings(tx, ctx.tenantId);
    return {
      invoice: { ...publicInvoice(r), text: r.text },
      queue: {
        position: pos >= 0 ? pos + 1 : null,
        total: queue.length,
        next: queue.find((q, i) => i > pos && q.id !== id)?.id ?? (pos < 0 ? (queue[0]?.id ?? null) : null),
        prev: pos > 0 ? (queue[pos - 1]?.id ?? null) : null,
      },
      categories: settings.categories,
    };
  });
}

export async function invoiceFile(ctx: TenantContext, id: string) {
  const r = await withTenant(db(), ctx.tenantId, (tx) => one(tx, ctx.tenantId, id));
  if (!r.storageKey) throw new HttpError(404, "Not found");
  return { data: await files().get(ctx.tenantId, r.storageKey), filename: r.filename, mime: r.mime };
}

const EDITABLE = [
  "supplier",
  "invoiceNo",
  "invoiceDate",
  "dueDate",
  "currency",
  "subtotal",
  "tax",
  "total",
  "category",
] as const;
type Editable = (typeof EDITABLE)[number];
const MONEY: Editable[] = ["subtotal", "tax", "total"];

function rowToExtracted(r: Row): ExtractedInvoice {
  return {
    isInvoice: !r.checks.some((c) => c.key === "is_invoice"),
    supplier: r.supplier,
    invoiceNo: r.invoiceNo,
    invoiceDate: r.invoiceDate,
    dueDate: r.dueDate,
    currency: r.currency,
    lines: r.lines,
    subtotal: r.subtotal,
    tax: r.tax,
    total: r.total,
    unsure: [],
  };
}

/** A person corrects fields; edited fields become "sure" and the checks run again. */
export async function editInvoice(ctx: TenantContext, id: string, patch: Record<string, unknown>) {
  await requirePack(ctx);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const r = await one(tx, ctx.tenantId, id);
    if (!["review", "ready", "failed"].includes(r.status)) {
      throw new HttpError(409, `This invoice is ${r.status}; it can't be changed`, "locked");
    }
    const set: Partial<Row> = {};
    const fields = { ...r.fields };
    const changed: string[] = [];
    const settings = await invoiceSettings(tx, ctx.tenantId);
    for (const k of EDITABLE) {
      if (!(k in patch)) continue;
      const raw = patch[k];
      let v: string | number | null;
      if (raw === null || raw === "") v = null;
      else if (MONEY.includes(k)) {
        const n = Number(String(raw).replace(/[^0-9.-]/g, ""));
        if (!Number.isFinite(n)) throw new HttpError(400, `${k} must be a number`);
        v = Math.round(n * 100) / 100;
      } else {
        v = String(raw).trim().slice(0, 200);
        if ((k === "invoiceDate" || k === "dueDate") && !/^\d{4}-\d{2}-\d{2}$/.test(v)) {
          throw new HttpError(400, `${k} must be a date as YYYY-MM-DD`);
        }
        if (k === "currency") v = v.toUpperCase().slice(0, 3);
        if (k === "category" && !settings.categories.includes(v)) {
          throw new HttpError(400, `Category must be one of: ${settings.categories.join(", ")}`);
        }
      }
      (set as Record<string, unknown>)[k] = v;
      fields[k] = { value: v === null ? null : String(v), confidence: "sure", note: `edited by ${ctx.email}` };
      changed.push(k);
    }
    if (!changed.length) throw new HttpError(400, "Nothing to change");
    const next = { ...r, ...set } as Row;
    const x = rowToExtracted(next);
    // Edited money fields mean a person read the figures: drop the "doesn't add up" flags on untouched ones only
    // if the arithmetic now holds.
    const fresh = fieldConfidence(x, checkInvoice(x));
    for (const k of ["subtotal", "tax", "total"] as const) {
      if (!changed.includes(k) && fields[k]?.note !== "the model could not read this clearly")
        fields[k] = fresh[k] ?? fields[k]!;
    }
    const a = await assess(tx, ctx.tenantId, id, x, fields, r.createdAt);
    await tx
      .update(invoices)
      .set({
        ...set,
        fields,
        checks: a.checks,
        duplicateOf: a.duplicateOf,
        status: r.status === "failed" ? "review" : a.status,
        error: null,
      })
      .where(and(eq(invoices.tenantId, ctx.tenantId), eq(invoices.id, id)));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "invoice.edit",
      targetType: "invoice",
      targetId: id,
      detail: { fields: changed },
    });
  });
  return getInvoice(ctx, id);
}

/** Approve (goes into the next import file) or reject (not an invoice / not ours). */
export async function decideInvoice(
  ctx: TenantContext,
  id: string,
  decision: "approve" | "reject",
  o: { confirmDuplicate?: boolean; reason?: string } = {},
) {
  await requirePack(ctx);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const r = await one(tx, ctx.tenantId, id);
    if (decision === "approve") {
      if (!["review", "ready"].includes(r.status)) throw new HttpError(409, `This invoice is ${r.status}`, "locked");
      if (r.checks.some((c) => c.key === "is_invoice")) {
        throw new HttpError(409, "This was read as not an invoice: edit the fields or reject it", "not_invoice");
      }
      const missing = (["supplier", "invoiceNo", "total"] as const).filter((k) => r[k] === null);
      if (missing.length) throw new HttpError(422, `Fill in ${missing.join(", ")} first`, "missing_fields");
      if (r.duplicateOf && !o.confirmDuplicate) {
        throw new HttpError(409, "This looks like a duplicate of an earlier invoice", "duplicate");
      }
    } else if (!["review", "ready", "failed", "approved"].includes(r.status)) {
      throw new HttpError(409, `This invoice is ${r.status}`, "locked");
    }
    await tx
      .update(invoices)
      .set({ status: decision === "approve" ? "approved" : "rejected", reviewedBy: ctx.userId, reviewedAt: new Date() })
      .where(and(eq(invoices.tenantId, ctx.tenantId), eq(invoices.id, id)));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: decision === "approve" ? "invoice.approve" : "invoice.reject",
      targetType: "invoice",
      targetId: id,
      detail: {
        supplier: r.supplier,
        invoiceNo: r.invoiceNo,
        total: r.total,
        ...(o.reason ? { reason: o.reason.slice(0, 200) } : {}),
      },
    });
  });
  return getInvoice(ctx, id);
}

export async function deleteInvoice(ctx: TenantContext, id: string) {
  const r = await withTenant(db(), ctx.tenantId, (tx) => one(tx, ctx.tenantId, id));
  if (r.status === "exported") throw new HttpError(409, "Exported invoices are kept for the audit trail", "locked");
  if (r.storageKey) await files().delete(ctx.tenantId, r.storageKey);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx.delete(invoices).where(and(eq(invoices.tenantId, ctx.tenantId), eq(invoices.id, id)));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "invoice.delete",
      targetType: "invoice",
      targetId: id,
      detail: { filename: r.filename },
    });
  });
}

const FORMATS: ExportFormat[] = ["quickbooks", "xero", "csv"];
const DATE_FORMATS: (DateFormat | "auto")[] = ["auto", "dmy", "mdy", "iso"];

/** Every approved invoice not yet exported (up to 100) into one import file. */
export async function exportInvoices(ctx: TenantContext, format: string, dateFormat?: string) {
  await requirePack(ctx);
  if (!FORMATS.includes(format as ExportFormat))
    throw new HttpError(400, `Format must be one of ${FORMATS.join(", ")}`);
  const exportId = crypto.randomUUID();
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const s = await invoiceSettings(tx, ctx.tenantId);
    const df = (dateFormat ?? s.dateFormat) as DateFormat | "auto";
    if (!DATE_FORMATS.includes(df)) throw new HttpError(400, "dateFormat must be auto, dmy, mdy or iso");
    const rows = await tx
      .select()
      .from(invoices)
      .where(and(eq(invoices.tenantId, ctx.tenantId), eq(invoices.status, "approved")))
      .orderBy(invoices.createdAt)
      .limit(100);
    if (!rows.length) throw new HttpError(409, "No approved invoices waiting for export", "nothing_to_export");
    const body = buildExport(format as ExportFormat, rows as ExportInvoice[], { ...exportOptions(s), dateFormat: df });
    const key = invoiceExportKey(ctx.tenantId, exportId);
    await files().put(ctx.tenantId, key, Buffer.from(body, "utf8"));
    await tx.insert(invoiceExports).values({
      id: exportId,
      tenantId: ctx.tenantId,
      format,
      count: rows.length,
      storageKey: key,
      createdBy: ctx.userId,
    });
    await tx
      .update(invoices)
      .set({ status: "exported", exportId })
      .where(
        and(
          eq(invoices.tenantId, ctx.tenantId),
          inArray(
            invoices.id,
            rows.map((r) => r.id),
          ),
        ),
      );
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "invoice.export",
      targetType: "invoice_export",
      targetId: exportId,
      detail: { format, count: rows.length },
    });
    return { id: exportId, format, count: rows.length };
  });
  return out;
}

export async function listExports(ctx: TenantContext) {
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(invoiceExports)
      .where(eq(invoiceExports.tenantId, ctx.tenantId))
      .orderBy(desc(invoiceExports.createdAt))
      .limit(100),
  );
  return rows.map(({ storageKey: _k, ...r }) => r);
}

export async function exportFile(ctx: TenantContext, id: string) {
  const [r] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(invoiceExports)
      .where(and(eq(invoiceExports.tenantId, ctx.tenantId), eq(invoiceExports.id, id))),
  );
  if (!r) throw new HttpError(404, "Not found");
  const day = r.createdAt.toISOString().slice(0, 10);
  return { data: await files().get(ctx.tenantId, r.storageKey), filename: `invoices-${r.format}-${day}.csv` };
}

// ---------------------------------------------------------------------------------------------------------------
// Import from a connected mailbox or folder, through the gateway as the signed-in person.

async function gwCall(ctx: TenantContext, handle: string, tool: string, args: Record<string, unknown>) {
  try {
    const r = await gw().gateway.callTool(ctx.tenantId, userPrincipal(ctx), `${handle}__${tool}`, args);
    const text = r.content[0]?.text ?? "";
    if (r.isError) throw new HttpError(502, text.slice(0, 300) || "The connector did not answer", "connector_error");
    return JSON.parse(text);
  } catch (e) {
    if (e instanceof GatewayError) {
      const status =
        e.code === "denied" ? 403 : e.code === "cap_reached" ? 429 : e.code === "approval_required" ? 202 : 503;
      throw new HttpError(status, e.message, e.code);
    }
    throw e;
  }
}

/** Mail and file connectors an invoice can come from. */
export async function invoiceSources(ctx: TenantContext) {
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx.select().from(connectors).where(eq(connectors.tenantId, ctx.tenantId)),
  );
  return rows
    .map((r) => ({ r, family: builtinKind(r.kind)?.family }))
    .filter((x) => x.family === "mail" || x.family === "files")
    .map(({ r, family }) => ({ id: r.id, name: r.name, kind: r.kind, family, status: r.status }));
}

async function alreadyImported(ctx: TenantContext, refs: string[]): Promise<Set<string>> {
  if (!refs.length) return new Set();
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select({ ref: invoices.sourceRef })
      .from(invoices)
      .where(and(eq(invoices.tenantId, ctx.tenantId), inArray(invoices.sourceRef, refs))),
  );
  return new Set(rows.map((r) => r.ref ?? ""));
}

/**
 * Newest messages' attachments (mail) or the files of one folder (files) that look like invoices, each read
 * once: a source reference (connector + message + file name, or connector + file id) skips repeats.
 */
export async function importFromConnector(
  ctx: TenantContext,
  connectorId: string,
  o: { limit?: number; folder?: string } = {},
) {
  await requirePack(ctx);
  const [c] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(connectors)
      .where(and(eq(connectors.tenantId, ctx.tenantId), eq(connectors.id, connectorId))),
  );
  if (!c) throw new HttpError(404, "Not found");
  const family = builtinKind(c.kind)?.family;
  if (family !== "mail" && family !== "files") throw new HttpError(400, "Pick a mailbox or a folder connector");
  if (c.status !== "ready") throw new HttpError(503, `${c.name} is not connected (${c.status})`, "not_ready");
  const limit = Math.min(Math.max(Number(o.limit) || 10, 1), 25);

  const candidates: { ref: string; name: string; fetch: () => Promise<{ data: string; mimeType?: string }> }[] = [];
  if (family === "mail") {
    const list = (await gwCall(ctx, c.handle, "list_messages", { limit })) as { id: string }[];
    for (const m of list) {
      const full = (await gwCall(ctx, c.handle, "read_message", { id: m.id })) as { attachments?: string[] };
      for (const name of full.attachments ?? []) {
        if (!INVOICE_FILES.test(name)) continue;
        candidates.push({
          ref: `${c.id}:${m.id}:${name}`.slice(0, 500),
          name,
          fetch: () => gwCall(ctx, c.handle, "get_attachment", { id: m.id, name }),
        });
      }
    }
  } else {
    const list = (await gwCall(ctx, c.handle, "list_files", {
      ...(o.folder ? { folder: o.folder } : {}),
      limit: 50,
    })) as { id: string; name: string; type?: string }[];
    for (const f of list) {
      if (f.type === "folder" || !INVOICE_FILES.test(f.name)) continue;
      candidates.push({
        ref: `${c.id}:${f.id}`.slice(0, 500),
        name: f.name,
        fetch: () => gwCall(ctx, c.handle, "download_file", { file: f.id }),
      });
    }
  }
  const seen = await alreadyImported(
    ctx,
    candidates.map((x) => x.ref),
  );
  const added: ReturnType<typeof publicInvoice>[] = [];
  let skipped = 0;
  for (const x of candidates.slice(0, 50)) {
    if (seen.has(x.ref)) {
      skipped++;
      continue;
    }
    if (added.length >= limit) break;
    const f = await x.fetch();
    const inv = await ingestInvoice(ctx, {
      filename: x.name,
      bytes: Buffer.from(f.data, "base64"),
      mime: f.mimeType,
      source: family,
      sourceRef: x.ref,
    });
    added.push(inv.invoice);
  }
  return { added, skipped, found: candidates.length };
}
