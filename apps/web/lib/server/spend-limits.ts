import { sendMail } from "@inferazo/auth";
import { loadConfig, SYSTEM_TENANT, tenantLogger } from "@inferazo/core";
import {
  bots,
  getDb,
  type LimitPeriod,
  type LimitScope,
  logActivity,
  member,
  periodEnd,
  periodStart,
  spendAlerts,
  spendCounters,
  spendLimits,
  tenantSettings,
  user,
  WARN_AT,
  withTenant,
} from "@inferazo/db";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { isAdmin } from "./bots";
import type { TenantContext } from "./context";
import { HttpError } from "./http";
import { db } from "./services";

/**
 * Spending limits (admins): the whole workspace, one bot or one person, per day or per month, with a warning at 80%
 * (shown in the app, emailed to admins when ticked) and a hard stop at 100%. Enforced in PgSpendMeter.reserve()
 * (packages/db/src/spend.ts) before every metered model call. Inferazo Cloud's $2 cap is fixed: admins may add bot
 * and person limits under it but no workspace limit.
 */
export interface LimitInput {
  scope?: string;
  scopeId?: string | null;
  period?: string;
  limitUsd?: number;
  emailWarning?: boolean;
}

async function people(tenantId: string) {
  return getDb(loadConfig().databaseUrl)
    .select({ id: member.userId, name: user.name, email: user.email, role: member.role })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(eq(member.organizationId, tenantId));
}

const ALERT_WORDS = {
  workspace: "The workspace's",
  bot: (n: string) => `${n}'s`,
  person: (n: string) => `${n}'s`,
};

function alertText(
  a: { level: string; scope: string; period: string; limitUsd: number; spentUsd: number },
  name: string,
) {
  const who =
    a.scope === "workspace"
      ? ALERT_WORDS.workspace
      : a.scope === "bot"
        ? ALERT_WORDS.bot(name)
        : ALERT_WORDS.person(name);
  const per = a.period === "day" ? "daily" : "monthly";
  return a.level === "stopped"
    ? `${who} ${per} spending limit of $${a.limitUsd.toFixed(2)} is reached ($${a.spentUsd.toFixed(2)} used): model calls stop until it resets.`
    : `${who} ${per} spending is over 80% of its $${a.limitUsd.toFixed(2)} limit ($${a.spentUsd.toFixed(2)} used).`;
}

export async function listLimits(ctx: TenantContext, now = new Date()) {
  const ppl = await people(ctx.tenantId);
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const [s] = await tx.select().from(tenantSettings).where(eq(tenantSettings.tenantId, ctx.tenantId));
    const tz = s?.timezone || "UTC";
    const botList = await tx.select({ id: bots.id, name: bots.name }).from(bots).where(eq(bots.tenantId, ctx.tenantId));
    const nameOf = (scope: string, id: string) =>
      scope === "bot"
        ? (botList.find((b) => b.id === id)?.name ?? "Deleted bot")
        : scope === "person"
          ? ppl.find((p) => p.id === id)?.name || ppl.find((p) => p.id === id)?.email || "Former member"
          : "Whole workspace";
    let rows = await tx.select().from(spendLimits).where(eq(spendLimits.tenantId, ctx.tenantId));
    // Members see the workspace's limits and their own.
    if (!isAdmin(ctx)) rows = rows.filter((l) => l.scope !== "person" || l.scopeId === ctx.userId);
    const limits: {
      id: string;
      scope: string;
      scopeId: string;
      scopeName: string;
      period: string;
      limitUsd: number;
      emailWarning: boolean;
      spentUsd: number;
      reservedUsd: number;
      periodStart: string;
      resetsAt: string;
      status: "ok" | "warning" | "stopped";
    }[] = [];
    const starts: string[] = [];
    for (const l of rows) {
      const start = periodStart(l.period as LimitPeriod, now, tz);
      starts.push(start);
      const [c] = await tx
        .select()
        .from(spendCounters)
        .where(
          and(
            eq(spendCounters.tenantId, ctx.tenantId),
            eq(spendCounters.limitId, l.id),
            eq(spendCounters.periodStart, start),
          ),
        );
      const spent = Number(c?.spentUsd ?? 0);
      const limitUsd = Number(l.limitUsd);
      limits.push({
        id: l.id,
        scope: l.scope,
        scopeId: l.scopeId,
        scopeName: nameOf(l.scope, l.scopeId),
        period: l.period,
        limitUsd,
        emailWarning: l.emailWarning,
        spentUsd: +spent.toFixed(6),
        reservedUsd: +Number(c?.reservedUsd ?? 0).toFixed(6),
        periodStart: start,
        resetsAt: periodEnd(l.period as LimitPeriod, start, tz).toISOString(),
        status: spent >= limitUsd ? "stopped" : spent >= limitUsd * WARN_AT ? "warning" : "ok",
      });
    }
    // Alerts of the current periods only (an alert of last month is history: the Activity log keeps it).
    const alerts = rows.length
      ? (
          await tx
            .select()
            .from(spendAlerts)
            .where(
              and(
                eq(spendAlerts.tenantId, ctx.tenantId),
                inArray(
                  spendAlerts.limitId,
                  rows.map((l) => l.id),
                ),
              ),
            )
            .orderBy(desc(spendAlerts.createdAt))
            .limit(50)
        ).filter((a) => limits.some((l) => l.id === a.limitId && l.periodStart === a.periodStart))
      : [];
    // A stopped alert replaces the warning of the same limit and period.
    const shown = alerts.filter(
      (a) => a.level === "stopped" || !alerts.some((b) => b.limitId === a.limitId && b.level === "stopped"),
    );
    return {
      canEdit: isAdmin(ctx),
      mode: loadConfig().mode,
      trial:
        s?.plan === "trial" && s.spendCapUsd !== null
          ? { capUsd: Number(s.spendCapUsd), spentUsd: +Number(s.spentUsd).toFixed(6) }
          : null,
      limits: limits.sort((a, b) => a.scope.localeCompare(b.scope) || a.scopeName.localeCompare(b.scopeName)),
      alerts: shown.map((a) => ({
        id: a.id,
        level: a.level,
        limitId: a.limitId,
        text: alertText(
          { ...a, limitUsd: Number(a.limitUsd), spentUsd: Number(a.spentUsd) },
          nameOf(a.scope, a.scopeId),
        ),
        createdAt: a.createdAt,
      })),
      bots: isAdmin(ctx) ? botList.sort((a, b) => a.name.localeCompare(b.name)) : [],
      people: isAdmin(ctx) ? ppl.map((p) => ({ id: p.id, name: p.name || p.email })) : [],
    };
  });
}

export async function setLimit(ctx: TenantContext, i: LimitInput) {
  const scope = i.scope as LimitScope;
  if (!["workspace", "bot", "person"].includes(scope)) throw new HttpError(400, "Say whom the limit is for");
  const period = i.period as LimitPeriod;
  if (period !== "day" && period !== "month") throw new HttpError(400, "A limit is per day or per month");
  const limitUsd = Number(i.limitUsd);
  if (!Number.isFinite(limitUsd) || limitUsd < 0.01 || limitUsd > 1_000_000)
    throw new HttpError(400, "A limit is between $0.01 and $1,000,000");
  const scopeId = scope === "workspace" ? "" : String(i.scopeId ?? "");
  const ppl = scope === "person" ? await people(ctx.tenantId) : [];
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const [s] = await tx.select().from(tenantSettings).where(eq(tenantSettings.tenantId, ctx.tenantId));
    if (scope === "workspace" && s?.plan === "trial")
      throw new HttpError(409, "The trial's $2 cap is fixed; you can add limits per bot or per person under it");
    if (scope === "bot") {
      const [b] = await tx
        .select({ id: bots.id })
        .from(bots)
        .where(and(eq(bots.tenantId, ctx.tenantId), eq(bots.id, scopeId)));
      if (!b) throw new HttpError(400, "Pick a bot");
    }
    if (scope === "person" && !ppl.some((p) => p.id === scopeId)) throw new HttpError(400, "Pick a person");
    const values = {
      id: crypto.randomUUID(),
      tenantId: ctx.tenantId,
      scope,
      scopeId,
      period,
      limitUsd: Math.round(limitUsd * 100) / 100,
      emailWarning: i.emailWarning === true,
      createdBy: ctx.userId,
    };
    const [row] = await tx
      .insert(spendLimits)
      .values(values)
      .onConflictDoUpdate({
        target: [spendLimits.tenantId, spendLimits.scope, spendLimits.scopeId, spendLimits.period],
        set: { limitUsd: values.limitUsd, emailWarning: values.emailWarning, updatedAt: new Date() },
      })
      .returning();
    // A raised limit may un-warn this period: its alerts are cleared so the new limit warns afresh.
    await tx.delete(spendAlerts).where(and(eq(spendAlerts.tenantId, ctx.tenantId), eq(spendAlerts.limitId, row!.id)));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "spend.limit_set",
      targetType: "spend_limit",
      targetId: row!.id,
      detail: { scope, scopeId: scopeId || null, period, limitUsd: values.limitUsd, emailWarning: values.emailWarning },
    });
    return row!;
  });
}

export async function removeLimit(ctx: TenantContext, id: string) {
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const [r] = await tx
      .delete(spendLimits)
      .where(and(eq(spendLimits.tenantId, ctx.tenantId), eq(spendLimits.id, id)))
      .returning();
    if (r)
      await logActivity(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorEmail: ctx.email,
        action: "spend.limit_remove",
        targetType: "spend_limit",
        targetId: id,
        detail: { scope: r.scope, scopeId: r.scopeId || null, period: r.period, limitUsd: Number(r.limitUsd) },
      });
    return !!r;
  });
}

/**
 * Email admins about new alerts of limits with "email at 80%" ticked (warnings and stops), once each. Runs every
 * 30 s in the web app (instrumentation.ts) over the workspaces that have such alerts. Returns how many were sent.
 */
export async function spendAlertTick(): Promise<number> {
  const tenants = (await db().execute(sql`SELECT tenant_id FROM spend_alert_tenants()`)).rows as {
    tenant_id: string;
  }[];
  let sent = 0;
  for (const { tenant_id: tenantId } of tenants) {
    const ppl = await people(tenantId);
    const admins = ppl.filter((p) => p.role === "owner" || p.role === "admin");
    const pending = await withTenant(db(), tenantId, async (tx) => {
      const list = await tx
        .select()
        .from(spendAlerts)
        .where(and(eq(spendAlerts.tenantId, tenantId), eq(spendAlerts.email, true), isNull(spendAlerts.emailedAt)));
      const botList = await tx.select({ id: bots.id, name: bots.name }).from(bots).where(eq(bots.tenantId, tenantId));
      return { list, botList };
    });
    for (const a of pending.list) {
      const name =
        a.scope === "bot"
          ? (pending.botList.find((b) => b.id === a.scopeId)?.name ?? "A bot")
          : (ppl.find((p) => p.id === a.scopeId)?.name ?? "A person");
      // Claim it first, so two web servers on one database never send the same alert twice.
      const claimed = await withTenant(db(), tenantId, (tx) =>
        tx
          .update(spendAlerts)
          .set({ emailedAt: new Date() })
          .where(and(eq(spendAlerts.tenantId, tenantId), eq(spendAlerts.id, a.id), isNull(spendAlerts.emailedAt)))
          .returning({ id: spendAlerts.id }),
      );
      if (claimed.length === 0) continue;
      const text = alertText({ ...a, limitUsd: Number(a.limitUsd), spentUsd: Number(a.spentUsd) }, name);
      try {
        for (const p of admins)
          await sendMail({
            to: p.email,
            tenantId,
            subject:
              a.level === "stopped" ? "Inferazo: a spending limit was reached" : "Inferazo: spending at 80% of a limit",
            text: `${text}\n\nSee Usage: ${loadConfig().appUrl.replace(/\/+$/, "")}/usage\n`,
          });
        sent++;
      } catch (e) {
        tenantLogger(tenantId).warn("spend alert email failed", { error: (e as Error).message });
      }
    }
  }
  return sent;
}

const g = globalThis as { __izSpendTimer?: ReturnType<typeof setInterval> };

export function startSpendAlertLoop() {
  if (process.env.SPEND_ALERT_LOOP === "0" || g.__izSpendTimer) return;
  let running = false;
  g.__izSpendTimer = setInterval(
    () => {
      if (running) return;
      running = true;
      spendAlertTick()
        .catch((e) => tenantLogger(SYSTEM_TENANT).warn("spend alert tick failed", { error: (e as Error).message }))
        .finally(() => {
          running = false;
        });
    },
    Number(process.env.SPEND_ALERT_INTERVAL_MS ?? 30_000),
  );
  g.__izSpendTimer.unref();
}
