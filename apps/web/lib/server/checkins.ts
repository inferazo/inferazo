/**
 * First-week check-ins, the web app's side (the worker's side is packages/bots/src/checkins.ts). The routine is made
 * when a person first opens a bot's chat in the bot's first 7 days: hourly, in the workspace's time zone, into that
 * chat, owned by that person. The person (or an admin) turns it off with "Stop check-ins" under a check-in, or the
 * switch on the bot's panel; it stays listed (paused) and can be deleted like any routine.
 */

import { CHECKIN_DAYS, CHECKIN_INSTRUCTIONS, CHECKIN_NAME, CHECKINS, isCheckin } from "@inferazo/bots/checkins";
import { nextRoutineTime } from "@inferazo/bots/web";
import { logActivity, routines, type Tx, tenantSettings, withTenant } from "@inferazo/db";
import { and, eq, sql } from "drizzle-orm";
import { isAdmin } from "./bots";
import type { TenantContext } from "./context";
import { HttpError } from "./http";
import { db } from "./services";

/** Make the check-in routine for this person's chat with a bot younger than a week (once per bot and person). */
export async function ensureCheckins(
  tx: Tx,
  ctx: TenantContext,
  bot: { id: string; createdAt: Date | string },
  roomId: string,
) {
  if (process.env.BOT_CHECKINS === "0") return null;
  const born = new Date(bot.createdAt).getTime();
  if (Date.now() - born >= CHECKIN_DAYS * 86_400_000) return null;
  const [had] = await tx
    .select({ id: routines.id })
    .from(routines)
    .where(
      and(
        eq(routines.tenantId, ctx.tenantId),
        eq(routines.botId, bot.id),
        eq(routines.createdBy, ctx.userId),
        sql`${routines.config}->>'builtin' = ${CHECKINS}`,
      ),
    )
    .limit(1);
  if (had) return null;
  const [s] = await tx
    .select({ tz: tenantSettings.timezone })
    .from(tenantSettings)
    .where(eq(tenantSettings.tenantId, ctx.tenantId));
  const r = {
    name: CHECKIN_NAME,
    trigger: "schedule",
    cron: "0 * * * *",
    timezone: s?.tz || "UTC",
    enabled: true,
    nightOnly: false,
  };
  const id = crypto.randomUUID();
  await tx.insert(routines).values({
    id,
    tenantId: ctx.tenantId,
    botId: bot.id,
    createdBy: ctx.userId,
    ...r,
    config: { builtin: CHECKINS, until: new Date(born + CHECKIN_DAYS * 86_400_000).toISOString() },
    instructions: CHECKIN_INSTRUCTIONS,
    roomId,
    deliver: "room",
    maxMinutes: 2,
    maxToolCalls: 4,
    nextRunAt: nextRoutineTime(r),
  });
  return id;
}

/** "Stop check-ins" / turn them back on: the routine's owner or an admin. */
export async function setCheckins(ctx: TenantContext, routineId: string, on: unknown) {
  if (typeof on !== "boolean") throw new HttpError(400, "Say on: true or false");
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const [r] = await tx
      .select()
      .from(routines)
      .where(and(eq(routines.tenantId, ctx.tenantId), eq(routines.id, routineId)));
    if (!r || !isCheckin(r) || (r.createdBy !== ctx.userId && !isAdmin(ctx))) throw new HttpError(404, "Not found");
    const next = on ? nextRoutineTime({ ...r, enabled: true }) : null;
    await tx
      .update(routines)
      .set({ enabled: on, nextRunAt: next })
      .where(and(eq(routines.tenantId, ctx.tenantId), eq(routines.id, routineId)));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: on ? "routine.checkins_on" : "routine.checkins_off",
      targetType: "routine",
      targetId: routineId,
      detail: { botId: r.botId },
    });
    return { id: routineId, enabled: on };
  });
}
