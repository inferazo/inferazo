import { logActivity, routines, withTenant } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { assertId } from "@/lib/server/bots";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json, notFound, readJson } from "@/lib/server/http";
import {
  cleanRoutine,
  hookChanges,
  publicRoutine,
  type RoutineInput,
  routineFinished,
  routineWhen,
} from "@/lib/server/routines";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const PATCH = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const { id } = await params;
  assertId(id);
  const input = await readJson<RoutineInput & { rotateHook?: boolean }>(req);
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const [cur] = await tx
      .select()
      .from(routines)
      .where(and(eq(routines.tenantId, ctx.tenantId), eq(routines.id, id)));
    if (!cur) return null;
    const merged: RoutineInput = { ...cur, room: undefined, ...input };
    // A new plain-language schedule replaces the stored cron or one-off time.
    if (input.schedule) {
      merged.cron = null;
      merged.runAt = null;
    }
    const r = await cleanRoutine(tx, ctx, merged);
    if (input.room === undefined) r.roomId = cur.roomId;
    const hook = hookChanges(ctx.tenantId, id, cur, r, input.rotateHook === true);
    // A different mailbox, folder or page is looked at afresh: what is there now is noted, not fired.
    const rewatch = cur.trigger !== r.trigger || JSON.stringify(cur.config) !== JSON.stringify(r.config);
    const [row] = await tx
      .update(routines)
      .set({ ...r, ...hook.set, ...(rewatch ? { state: {} } : {}) })
      .where(and(eq(routines.tenantId, ctx.tenantId), eq(routines.id, id)))
      .returning();
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "routine.update",
      targetType: "routine",
      targetId: id,
      detail: {
        name: r.name,
        schedule: routineWhen(r),
        enabled: r.enabled,
        newAddress: hook.reveal?.url ? true : undefined,
      },
    });
    return { row: row!, hook: hook.reveal };
  });
  if (!out) throw notFound();
  return json({
    routine: publicRoutine({ ...out.row, when: routineWhen(out.row), finished: routineFinished(out.row) }),
    hook: out.hook,
  });
});

export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const { id } = await params;
  assertId(id);
  const ok = await withTenant(db(), ctx.tenantId, async (tx) => {
    const [r] = await tx
      .delete(routines)
      .where(and(eq(routines.tenantId, ctx.tenantId), eq(routines.id, id)))
      .returning();
    if (r)
      await logActivity(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorEmail: ctx.email,
        action: "routine.delete",
        targetType: "routine",
        targetId: id,
        detail: { name: r.name },
      });
    return !!r;
  });
  if (!ok) throw notFound();
  return json({ ok: true });
});
