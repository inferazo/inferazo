import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { exportInvoices, listExports } from "@/lib/server/invoices";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json({ exports: await listExports(ctx) });
});

/** {format: "quickbooks" | "xero" | "csv", dateFormat?}: every approved invoice into one import file. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ format?: string; dateFormat?: string }>(req);
  return json(await exportInvoices(ctx, String(b.format ?? ""), b.dateFormat), 201);
});
