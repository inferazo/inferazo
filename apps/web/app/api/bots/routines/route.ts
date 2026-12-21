import { botRuns, bots, logActivity, routines, tenantSettings, triggerEvents, withTenant } from "@inferazo/db";
import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";
import { routineProblem } from "@/lib/routine-status";
import { routineMode, templateById } from "@/lib/routine-templates";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { assertPlanRoomFor } from "@/lib/server/entitlements";
import { handle, json, readJson } from "@/lib/server/http";
import {
  adoptWorkspaceTimeZone,
  cleanRoutine,
  hookChanges,
  publicRoutine,
  type RoutineInput,
  routineFinished,
  routineWhen,
  watchableConnectors,
} from "@/lib/server/routines";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const list = await tx
      .select({ r: routines, botName: bots.name, botScopes: bots.scopes })
      .from(routines)
      .innerJoin(bots, and(eq(bots.tenantId, routines.tenantId), eq(bots.id, routines.botId)))
      .where(eq(routines.tenantId, ctx.tenantId))
      .orderBy(routines.name);
    const history = await tx
      .select({
        id: botRuns.id,
        routineId: botRuns.routineId,
        botName: bots.name,
        trigger: botRuns.trigger,
        status: botRuns.status,
        result: botRuns.result,
        error: botRuns.error,
        toolCalls: botRuns.toolCalls,
        costUsd: botRuns.costUsd,
        createdAt: botRuns.createdAt,
        finishedAt: botRuns.finishedAt,
      })
      .from(botRuns)
      .innerJoin(bots, and(eq(bots.tenantId, botRuns.tenantId), eq(bots.id, botRuns.botId)))
      .where(and(eq(botRuns.tenantId, ctx.tenantId), isNotNull(botRuns.routineId)))
      .orderBy(desc(botRuns.createdAt))
      .limit(50);
    const events = await tx
      .select({
        id: triggerEvents.id,
        routineId: triggerEvents.routineId,
        status: triggerEvents.status,
        summary: triggerEvents.summary,
        runId: triggerEvents.runId,
        createdAt: triggerEvents.createdAt,
      })
      .from(triggerEvents)
      .where(eq(triggerEvents.tenantId, ctx.tenantId))
      .orderBy(desc(triggerEvents.createdAt))
      .limit(100);
    // Each routine's own last run (the shared history above is only the 50 newest of all routines).
    const lastIds = list.map(({ r }) => r.lastRunId).filter((x): x is string => !!x);
    const lastRuns = lastIds.length
      ? await tx
          .select({
            id: botRuns.id,
            status: botRuns.status,
            error: botRuns.error,
            costUsd: botRuns.costUsd,
            createdAt: botRuns.createdAt,
            startedAt: botRuns.startedAt,
            finishedAt: botRuns.finishedAt,
          })
          .from(botRuns)
          .where(and(eq(botRuns.tenantId, ctx.tenantId), inArray(botRuns.id, lastIds)))
      : [];
    // Starts that never reached the bot for a reason worth showing (out of budget, paused, could not check).
    const skips = await tx
      .selectDistinctOn([triggerEvents.routineId], {
        routineId: triggerEvents.routineId,
        status: triggerEvents.status,
        summary: triggerEvents.summary,
        createdAt: triggerEvents.createdAt,
      })
      .from(triggerEvents)
      .where(
        and(eq(triggerEvents.tenantId, ctx.tenantId), inArray(triggerEvents.status, ["budget", "paused", "error"])),
      )
      .orderBy(triggerEvents.routineId, desc(triggerEvents.createdAt));
    const [settings] = await tx
      .select({ paused: tenantSettings.routinesPaused })
      .from(tenantSettings)
      .where(eq(tenantSettings.tenantId, ctx.tenantId));
    const watchable = await watchableConnectors(tx, ctx.tenantId);
    const nameOf = (r: { config: Record<string, unknown> }) =>
      watchable.find((c) => c.id === r.config.connectorId)?.name;
    return {
      routines: list.map(({ r, botName, botScopes }) => {
        const lastRun = lastRuns.find((x) => x.id === r.lastRunId) ?? null;
        return publicRoutine({
          ...r,
          botName,
          when: routineWhen({ ...r, connectorName: nameOf(r) }),
          finished: routineFinished(r),
          mode: routineMode({ scopes: botScopes }, r),
          templateTitle: r.templateId ? (templateById(r.templateId)?.title ?? null) : null,
          lastRun,
          problem: routineProblem(
            lastRun,
            skips.find((x) => x.routineId === r.id),
          ),
        });
      }),
      paused: settings?.paused ?? false,
      history,
      events,
      connectors: watchable.filter((c) => c.status === "ready").map(({ id, name, use }) => ({ id, name, use })),
    };
  });
  return json(out);
});

export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const input = await readJson<RoutineInput>(req);
  await assertPlanRoomFor(ctx.tenantId, "routines");
  const row = await withTenant(db(), ctx.tenantId, async (tx) => {
    const r = await cleanRoutine(tx, ctx, input);
    const id = crypto.randomUUID();
    const hook = hookChanges(ctx.tenantId, id, null, r);
    const [row] = await tx
      .insert(routines)
      .values({ id, tenantId: ctx.tenantId, createdBy: ctx.userId, ...r, ...hook.set })
      .returning();
    // The editor sends the browser's zone: the first one becomes the workspace's (bots are told the time in it).
    if (input.timezone) await adoptWorkspaceTimeZone(tx, ctx.tenantId, r.timezone);
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "routine.create",
      targetType: "routine",
      targetId: row!.id,
      detail: { name: r.name, schedule: routineWhen(r), botId: r.botId },
    });
    return { routine: publicRoutine(row!), hook: hook.reveal };
  });
  return json(row, 201);
});
