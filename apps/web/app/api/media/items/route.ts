import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { itemsById } from "@/lib/server/media";

export const dynamic = "force-dynamic";

/** Poll a few items by id (?ids=a,b); ids of another tenant are simply not returned. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const ids = (new URL(req.url).searchParams.get("ids") ?? "").split(",").filter(Boolean);
  return json({ items: await itemsById(ctx, ids) });
});
