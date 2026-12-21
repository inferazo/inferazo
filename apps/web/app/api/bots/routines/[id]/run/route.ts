import { createRun } from "@inferazo/bots/web";
import { routines, withTenant } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { assertId, botError } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { handle, json, notFound } from "@/lib/server/http";
import { db } from "@/lib/server/services";
import { assertTrialActive, getSettings } from "@/lib/server/tenants";

export const dynamic = "force-dynamic";

/** "Run once now" for a routine. */
export const POST = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  const run = await withTenant(db(), ctx.tenantId, async (tx) => {
    assertTrialActive(await getSettings(tx, ctx.tenantId));
    const [r] = await tx
      .select()
      .from(routines)
      .where(and(eq(routines.tenantId, ctx.tenantId), eq(routines.id, id)));
    if (!r) throw notFound();
    const run = await createRun(tx, ctx.tenantId, {
      botId: r.botId,
      trigger: "manual",
      input: r.instructions,
      routineId: r.id,
      roomId: r.deliver === "room" ? r.roomId : null,
      createdBy: ctx.userId,
    }).catch(botError);
    await tx
      .update(routines)
      .set({ lastRunId: run.id })
      .where(and(eq(routines.tenantId, ctx.tenantId), eq(routines.id, id)));
    return run;
  });
  return json({ run: { id: run.id, status: run.status } }, 202);
});
