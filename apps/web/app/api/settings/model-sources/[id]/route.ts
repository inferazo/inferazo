import { modelSources, tenantSettings, withTenant } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { audit } from "@/lib/server/admin";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";
import { checkUses } from "../shared";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const PATCH = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const id = (await params).id;
  const b = await readJson<{ enabled?: boolean; allowedUses?: string[]; defaultModel?: string }>(req);
  const patch: Partial<typeof modelSources.$inferInsert> = {};
  if (typeof b.enabled === "boolean") patch.enabled = b.enabled;
  if (b.allowedUses !== undefined) patch.allowedUses = checkUses(b.allowedUses);
  if (typeof b.defaultModel === "string") patch.defaultModel = b.defaultModel;
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .update(modelSources)
      .set(patch)
      .where(and(eq(modelSources.tenantId, ctx.tenantId), eq(modelSources.id, id)))
      .returning({ id: modelSources.id }),
  );
  if (rows.length === 0) throw new HttpError(404, "Not found");
  await audit(ctx, "admin.model_source_change", "model_source", id, patch as Record<string, unknown>);
  return json({ ok: true });
});

export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const id = (await params).id;
  const rows = await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx
      .update(tenantSettings)
      .set({ askSourceId: null })
      .where(and(eq(tenantSettings.tenantId, ctx.tenantId), eq(tenantSettings.askSourceId, id)));
    return tx
      .delete(modelSources)
      .where(and(eq(modelSources.tenantId, ctx.tenantId), eq(modelSources.id, id)))
      .returning({ id: modelSources.id });
  });
  if (rows.length === 0) throw new HttpError(404, "Not found");
  await audit(ctx, "admin.model_source_remove", "model_source", id, {});
  return json({ ok: true });
});
