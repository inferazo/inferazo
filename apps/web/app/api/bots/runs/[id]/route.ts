import { botApprovals, botRuns, botSteps, bots, withTenant } from "@inferazo/db";
import { and, asc, eq } from "drizzle-orm";
import { assertId } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { handle, json, notFound } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/** One run: every step (model calls, tool calls, approvals) in order. The transcript stays server-side. */
export const GET = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const [run] = await tx
      .select()
      .from(botRuns)
      .where(and(eq(botRuns.tenantId, ctx.tenantId), eq(botRuns.id, id)));
    if (!run) return null;
    const [bot] = await tx
      .select({ id: bots.id, name: bots.name })
      .from(bots)
      .where(and(eq(bots.tenantId, ctx.tenantId), eq(bots.id, run.botId)));
    const steps = await tx
      .select()
      .from(botSteps)
      .where(and(eq(botSteps.tenantId, ctx.tenantId), eq(botSteps.runId, id)))
      .orderBy(asc(botSteps.createdAt));
    const approvals = await tx
      .select()
      .from(botApprovals)
      .where(and(eq(botApprovals.tenantId, ctx.tenantId), eq(botApprovals.runId, id)));
    const { messages: _m, tokenHash: _t, ...r } = run;
    return { run: r, bot, steps, approvals };
  });
  if (!out) throw notFound();
  return json(out);
});
