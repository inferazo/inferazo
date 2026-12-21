import { requireTenant } from "@/lib/server/context";
import { deleteDocument, getDocument } from "@/lib/server/documents";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { storageKey: _k, ...d } = await getDocument(ctx, (await params).id);
  return json({ document: d });
});

export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  await deleteDocument(ctx, (await params).id);
  return json({ ok: true });
});
