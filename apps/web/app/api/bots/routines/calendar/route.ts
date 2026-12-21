import { bots, routines, tenantSettings, withTenant } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json } from "@/lib/server/http";
import { upcomingRuns } from "@/lib/server/routines";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/**
 * Upcoming scheduled runs between ?from and ?to (ISO; at most 42 days apart), for the Calendar view. Paused routines
 * are included with paused: true (shown greyed), so a person sees what switching one on would do.
 */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const u = new URL(req.url);
  const from = new Date(u.searchParams.get("from") ?? Date.now());
  const to = new Date(u.searchParams.get("to") ?? Date.now() + 7 * 86_400_000);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from)
    throw new HttpError(400, "Give from and to as dates, from before to");
  if (to.getTime() - from.getTime() > 42 * 86_400_000) throw new HttpError(400, "At most 42 days at a time");
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const list = await tx
      .select({ r: routines, botName: bots.name })
      .from(routines)
      .innerJoin(bots, and(eq(bots.tenantId, routines.tenantId), eq(bots.id, routines.botId)))
      .where(and(eq(routines.tenantId, ctx.tenantId), eq(routines.trigger, "schedule")));
    const [s] = await tx
      .select({ paused: tenantSettings.routinesPaused })
      .from(tenantSettings)
      .where(eq(tenantSettings.tenantId, ctx.tenantId));
    const runs: { routineId: string; name: string; botId: string; botName: string; at: string; paused: boolean }[] = [];
    const busy: { routineId: string; name: string }[] = [];
    for (const { r, botName } of list) {
      const { times, more } = upcomingRuns(r, from, to, 300);
      if (more) busy.push({ routineId: r.id, name: r.name });
      for (const t of times)
        runs.push({
          routineId: r.id,
          name: r.name,
          botId: r.botId,
          botName,
          at: t.toISOString(),
          paused: !r.enabled || !!s?.paused,
        });
    }
    runs.sort((a, b) => a.at.localeCompare(b.at));
    return { from: from.toISOString(), to: to.toISOString(), runs, busy };
  });
  return json(out);
});
