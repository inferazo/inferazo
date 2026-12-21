import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { deleteItem, getItem, publicItem } from "@/lib/server/media";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const GET = handle(async (req, { params }: P) =>
  json({ item: publicItem(await getItem(await requireTenant(req), (await params).id)) }),
);

export const DELETE = handle(async (req, { params }: P) => {
  await deleteItem(await requireTenant(req), (await params).id);
  return json({ ok: true });
});
