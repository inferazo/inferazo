import { botRuns, botSteps, routines, withTenant } from "@inferazo/db";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { routineProblem } from "@/lib/routine-status";
import { assertId } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { handle, json, notFound } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/**
 * Run history of one routine: its last 50 runs with status, duration, cost, the output (its reply, or the room the
 * reply went to) and every step, newest first. The transcript itself stays server-side.
 */
export const GET = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const [r] = await tx
      .select({ id: routines.id, name: routines.name, botId: routines.botId })
      .from(routines)
      .where(and(eq(routines.tenantId, ctx.tenantId), eq(routines.id, id)));
    if (!r) return null;
    const runs = await tx
      .select({
        id: botRuns.id,
        trigger: botRuns.trigger,
        status: botRuns.status,
        result: botRuns.result,
        error: botRuns.error,
        roomId: botRuns.roomId,
        toolCalls: botRuns.toolCalls,
        modelCalls: botRuns.modelCalls,
        costUsd: botRuns.costUsd,
        createdAt: botRuns.createdAt,
        startedAt: botRuns.startedAt,
        finishedAt: botRuns.finishedAt,
      })
      .from(botRuns)
      .where(and(eq(botRuns.tenantId, ctx.tenantId), eq(botRuns.routineId, id)))
      .orderBy(desc(botRuns.createdAt))
      .limit(50);
    const steps = runs.length
      ? await tx
          .select({
            runId: botSteps.runId,
            kind: botSteps.kind,
            tool: botSteps.tool,
            status: botSteps.status,
            detail: botSteps.detail,
            createdAt: botSteps.createdAt,
          })
          .from(botSteps)
          .where(
            and(
              eq(botSteps.tenantId, ctx.tenantId),
              inArray(
                botSteps.runId,
                runs.map((x) => x.id),
              ),
            ),
          )
          .orderBy(asc(botSteps.createdAt))
      : [];
    return {
      routine: r,
      runs: runs.map((x) => ({
        ...x,
        durationS:
          x.startedAt && x.finishedAt
            ? Math.max(0, Math.round((x.finishedAt.getTime() - x.startedAt.getTime()) / 1000))
            : null,
        problem: routineProblem(x, null),
        steps: steps.filter((s) => s.runId === x.id).map(({ runId: _r, ...s }) => s),
      })),
    };
  });
  if (!out) throw notFound();
  return json(out);
});
