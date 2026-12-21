import { removeDevice, renameDevice } from "@/lib/server/connect";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

type P = { params: Promise<{ id: string }> };

/** Rename one of my connected computers. */
export const PATCH = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  return json(await renameDevice(ctx, (await params).id, await readJson<{ name?: unknown }>(req)));
});

/** Remove it: its token stops working and its tunnel is dropped now. */
export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  return json(await removeDevice(ctx, (await params).id));
});
