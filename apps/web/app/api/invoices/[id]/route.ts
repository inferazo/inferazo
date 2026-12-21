import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { deleteInvoice, editInvoice, getInvoice } from "@/lib/server/invoices";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  return json(await getInvoice(ctx, (await params).id));
});

/** Correct fields: {supplier?, invoiceNo?, invoiceDate?, dueDate?, currency?, subtotal?, tax?, total?, category?}. */
export const PATCH = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  return json(await editInvoice(ctx, (await params).id, await readJson<Record<string, unknown>>(req)));
});

export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  await deleteInvoice(ctx, (await params).id);
  return json({ ok: true });
});
