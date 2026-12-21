import { logActivity, withTenant } from "@inferazo/db";
import { REGIONS } from "@/lib/invoice-export";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { setFeature } from "@/lib/server/features";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { invoiceSettings } from "@/lib/server/invoices";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json({ settings: await withTenant(db(), ctx.tenantId, (tx) => invoiceSettings(tx, ctx.tenantId)) });
});

const TAX_KEYS = ["xeroTaxType", "xeroZeroTaxType", "qbTaxCode", "qbZeroTaxCode", "qbDefaultAccount"] as const;

function accountMap(v: unknown, name: string): Record<string, string> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new HttpError(400, `${name}: an object`);
  return Object.fromEntries(
    Object.entries(v as Record<string, unknown>)
      .slice(0, 50)
      .map(([k, x]) => [
        String(k).trim().slice(0, 80),
        String(x ?? "")
          .trim()
          .slice(0, 80),
      ])
      .filter(([k, x]) => k && x),
  );
}

/**
 * Admins: categories, region, account per category (Xero/CSV code and QuickBooks name), default accounts, tax names
 * for Xero and QuickBooks (taxed and no-tax bills), and the date order ("auto" follows the region and the importer).
 * Changing the region without sending tax names puts the new region's defaults back.
 */
export const PUT = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const b = await readJson<Record<string, unknown>>(req);
  const patch: Record<string, unknown> = {};
  const str = (v: unknown, max = 80) =>
    String(v ?? "")
      .trim()
      .slice(0, max);
  if (b.categories !== undefined) {
    if (!Array.isArray(b.categories) || b.categories.length > 50) throw new HttpError(400, "categories: a list");
    patch.categories = [...new Set(b.categories.map((c) => str(c)).filter(Boolean))];
  }
  if (b.region !== undefined) {
    if (!REGIONS.some((r) => r.id === b.region)) {
      throw new HttpError(400, `region: one of ${REGIONS.map((r) => r.id).join(", ")}`);
    }
    patch.region = b.region;
    for (const k of TAX_KEYS) if (b[k] === undefined) patch[k] = undefined;
    patch.taxCode = undefined;
  }
  if (b.accounts !== undefined) patch.accounts = accountMap(b.accounts, "accounts");
  if (b.qbAccounts !== undefined) patch.qbAccounts = accountMap(b.qbAccounts, "qbAccounts");
  if (b.defaultAccount !== undefined) patch.defaultAccount = str(b.defaultAccount, 40);
  for (const k of TAX_KEYS) if (b[k] !== undefined) patch[k] = str(b[k], 60);
  if (TAX_KEYS.some((k) => b[k] !== undefined)) patch.taxCode = undefined;
  // Before release 2 one tax code served both files; still accepted.
  if (b.taxCode !== undefined) {
    patch.xeroTaxType = str(b.taxCode, 60);
    patch.qbTaxCode = str(b.taxCode, 60);
    patch.taxCode = undefined;
  }
  if (b.dateFormat !== undefined) {
    if (!["auto", "dmy", "mdy", "iso"].includes(String(b.dateFormat))) {
      throw new HttpError(400, "dateFormat: auto, dmy, mdy or iso");
    }
    patch.dateFormat = b.dateFormat;
  }
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await setFeature(tx, ctx.tenantId, "invoices", patch, ctx.userId);
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "admin.invoice_settings",
      targetType: "feature",
      targetId: "invoices",
      detail: { changed: Object.keys(patch).filter((k) => patch[k] !== undefined) },
    });
  });
  return json({ settings: await withTenant(db(), ctx.tenantId, (tx) => invoiceSettings(tx, ctx.tenantId)) });
});
