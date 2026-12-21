import { requireTenant } from "@/lib/server/context";
import { changeSource, removeSource } from "@/lib/server/data";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** Rename a source or share it with the workspace. */
export const PATCH = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ name?: string; workspace?: boolean }>(req);
  return json({ source: await changeSource(ctx, (await params).id, b) });
});

export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  await removeSource(ctx, (await params).id);
  return json({ ok: true });
});
