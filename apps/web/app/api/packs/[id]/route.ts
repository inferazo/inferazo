import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle, json } from "@/lib/server/http";
import { installPack, listPacks, packItemsOf, uninstallPack } from "@/lib/server/packs";

export const dynamic = "force-dynamic";
export const maxDuration = 120;
type P = { params: Promise<{ id: string }> };

export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const id = (await params).id;
  const pack = (await listPacks(ctx)).find((p) => p.id === id);
  if (!pack) throw new HttpError(404, "Not found");
  const items = pack.installed ? await packItemsOf(ctx, id) : [];
  return json({ pack, items: items.map(({ tenantId: _t, ...i }) => i) });
});

/** Install (admins only): runs the pack's quick check, then applies it. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const r = await installPack(ctx, (await params).id);
  return json(r, r.installed.length ? 201 : 200);
});

export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  return json(await uninstallPack(ctx, (await params).id));
});
