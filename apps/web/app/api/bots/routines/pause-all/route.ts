import { logActivity, tenantSettings, withTenant } from "@inferazo/db";
import { eq } from "drizzle-orm";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/**
 * Pause all (admins): { paused: true } stops every routine and trigger of the workspace from starting; { paused:
 * false } lets them start again. Each routine keeps its own on/off switch, so resuming brings back exactly the
 * ones that were on.
 */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const { paused } = await readJson<{ paused?: unknown }>(req);
  if (typeof paused !== "boolean") throw new HttpError(400, "Say paused: true or false");
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx.update(tenantSettings).set({ routinesPaused: paused }).where(eq(tenantSettings.tenantId, ctx.tenantId));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: paused ? "routine.pause_all" : "routine.resume_all",
      targetType: "workspace",
      targetId: ctx.tenantId,
      detail: {},
    });
  });
  return json({ paused });
});
