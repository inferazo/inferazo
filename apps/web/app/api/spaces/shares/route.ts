import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { listShares, shareableItems, shareItem, unshareItem } from "@/lib/server/spaces";

export const dynamic = "force-dynamic";

/** Items shared out of and into the current space. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json({ ...(await listShares(ctx)), items: await shareableItems(ctx) });
});

/** Share an item of the current space into another space you belong to: { type, id, spaceId }. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await shareItem(ctx, await readJson(req)), 201);
});

/** Take a share back: { type, id, spaceId }. */
export const DELETE = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await unshareItem(ctx, await readJson(req)));
});
