import { deleteConnection, updateConnection } from "@/lib/server/chat";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const PATCH = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  return json({ connection: await updateConnection(ctx, id, await readJson(req)) });
});

export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  await deleteConnection(ctx, id);
  return json({ ok: true });
});
