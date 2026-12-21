import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { listPacks } from "@/lib/server/packs";

export const dynamic = "force-dynamic";

/** Every pack in the catalog with this workspace's install state. Anyone in the workspace may look. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json({ packs: await listPacks(ctx), canManage: ctx.role === "owner" || ctx.role === "admin" });
});
