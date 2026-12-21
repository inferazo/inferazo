import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { deleteItem, updateItem } from "@/lib/server/vault";

export const dynamic = "force-dynamic";

/** Change an item's name, note, bots, connectors or sites, or replace its value (the old value is never shown). */
export const PATCH = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req);
  return json(await updateItem(ctx, (await params).id, await req.json()));
});

export const DELETE = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req);
  return json(await deleteItem(ctx, (await params).id));
});
