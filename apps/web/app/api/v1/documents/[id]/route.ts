import { deleteDocument, getDocument } from "@/lib/server/documents";
import { apiAuth, apiHandle } from "@/lib/server/public-api";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const GET = apiHandle(async (req, { params }: P) => {
  const ctx = await apiAuth(req, "documents");
  const { storageKey: _k, ...d } = await getDocument(ctx, (await params).id);
  return Response.json({ document: d });
});

export const DELETE = apiHandle(async (req, { params }: P) => {
  const ctx = await apiAuth(req, "documents");
  await deleteDocument(ctx, (await params).id);
  return Response.json({ deleted: true });
});
