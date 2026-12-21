import { aiUsedUpMessage, loadConfig } from "@inferazo/core";
import {
  type Reservation,
  SpendCapReachedError,
  type SpendHold,
  SpendLimitReachedError,
  type SpendMeter,
  type SpendWho,
  type UsageRecord,
} from "@inferazo/models";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { logActivity } from "./activity";
import { modelUsage, spendAlerts, spendCounters, spendLimits } from "./app-schema";
import { type Db, type Tx, withTenant } from "./client";

/**
 * Spending: the workspace's overall cap (Inferazo Cloud's fixed $2, tenant_settings.spend_cap_usd) and the limits
 * admins set (spend_limits: the whole workspace, one bot or one person, per day or per month). Every metered model
 * call reserves its estimate first; reserve() locks the tenant's settings row (SELECT ... FOR UPDATE), so all
 * reservations of a workspace are serialised and parallel runs cannot overshoot any limit by more than the error of
 * the estimates. Each limit keeps one counter per period (spend_counters: spent and reserved), keyed by the period's
 * first day in the workspace's time zone, so a new day or month starts from zero without a reset job.
 *
 * Crossing 80% of a limit writes a warning, reaching it a "stopped" alert (spend_alerts, once per limit and period,
 * plus an activity entry); the Usage and Routines pages show them, and the web app emails admins for limits with
 * email_warning on.
 */

export type LimitScope = "workspace" | "bot" | "person";
export type LimitPeriod = "day" | "month";

export const WARN_AT = 0.8;

function wall(now: Date, tz: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return { y: Number(get("year")), m: Number(get("month")), d: Number(get("day")) };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** The first day of the period `now` falls in, on the workspace's clock: "2026-12-17" (day) or "2026-12-01" (month). */
export function periodStart(period: LimitPeriod, now: Date, tz = "UTC"): string {
  const w = wall(now, safeZone(tz));
  return period === "day" ? `${w.y}-${pad(w.m)}-${pad(w.d)}` : `${w.y}-${pad(w.m)}-01`;
}

/** When the period that started on `start` ends (midnight on the workspace's clock), as an instant. */
export function periodEnd(period: LimitPeriod, start: string, tz = "UTC"): Date {
  const [y, m, d] = start.split("-").map(Number) as [number, number, number];
  const next = period === "day" ? new Date(Date.UTC(y, m - 1, d + 1)) : new Date(Date.UTC(y, m, 1));
  // Midnight of `next` in tz: start from UTC midnight and correct by the zone's offset at that moment (twice, for DST).
  let t = next.getTime();
  for (let i = 0; i < 2; i++) {
    const w = wall(new Date(t), safeZone(tz));
    const hm = new Intl.DateTimeFormat("en-GB", {
      timeZone: safeZone(tz),
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(new Date(t));
    const [h, mi] = hm.split(":").map(Number) as [number, number];
    const asUtc = Date.UTC(w.y, w.m - 1, w.d, h, mi);
    t += next.getTime() - asUtc;
  }
  return new Date(t);
}

function safeZone(tz: string): string {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return tz;
  } catch {
    return "UTC";
  }
}

const WHO_WORDS: Record<LimitScope, string> = { workspace: "The workspace's", bot: "This bot's", person: "Your" };
const PERIOD_WORDS: Record<LimitPeriod, string> = { day: "daily", month: "monthly" };

export function limitMessage(scope: LimitScope, period: LimitPeriod, limitUsd: number, resetsAt: Date): string {
  return `Paused: budget. ${WHO_WORDS[scope]} ${PERIOD_WORDS[period]} spending limit ($${limitUsd.toFixed(2)}) is reached; it resets ${resetsAt.toISOString().replace("T", " ").slice(0, 16)} UTC.`;
}

interface LimitRow {
  id: string;
  scope: LimitScope;
  scopeId: string;
  period: LimitPeriod;
  limitUsd: number;
  emailWarning: boolean;
}

/** The limits that apply to a call for `who`: the workspace's, the bot's and the person's. */
async function applicable(tx: Tx, tenantId: string, who: SpendWho | undefined): Promise<LimitRow[]> {
  const rows = await tx
    .select()
    .from(spendLimits)
    .where(
      and(
        eq(spendLimits.tenantId, tenantId),
        or(
          eq(spendLimits.scope, "workspace"),
          who?.botId ? and(eq(spendLimits.scope, "bot"), eq(spendLimits.scopeId, who.botId)) : sql`false`,
          who?.userId ? and(eq(spendLimits.scope, "person"), eq(spendLimits.scopeId, who.userId)) : sql`false`,
        ),
      ),
    );
  return rows.map((r) => ({
    ...r,
    scope: r.scope as LimitScope,
    period: r.period as LimitPeriod,
    limitUsd: Number(r.limitUsd),
  }));
}

/** A limit's counter for a period, created at zero on first use; locked for update by the caller's transaction. */
async function counter(tx: Tx, tenantId: string, limitId: string, start: string) {
  await tx
    .insert(spendCounters)
    .values({ tenantId, limitId, periodStart: start, spentUsd: 0, reservedUsd: 0 })
    .onConflictDoNothing();
  const [c] = await tx
    .select()
    .from(spendCounters)
    .where(
      and(
        eq(spendCounters.tenantId, tenantId),
        eq(spendCounters.limitId, limitId),
        eq(spendCounters.periodStart, start),
      ),
    )
    .for("update");
  return { spent: Number(c!.spentUsd), reserved: Number(c!.reservedUsd) };
}

async function alert(
  tx: Tx,
  tenantId: string,
  l: LimitRow,
  start: string,
  level: "warning" | "stopped",
  spentUsd: number,
) {
  const inserted = await tx
    .insert(spendAlerts)
    .values({
      id: crypto.randomUUID(),
      tenantId,
      limitId: l.id,
      periodStart: start,
      level,
      scope: l.scope,
      scopeId: l.scopeId,
      period: l.period,
      limitUsd: l.limitUsd,
      spentUsd,
      email: l.emailWarning,
    })
    .onConflictDoNothing()
    .returning({ id: spendAlerts.id });
  if (inserted.length)
    await logActivity(tx, {
      tenantId,
      action: level === "warning" ? "spend.warning" : "spend.limit_reached",
      targetType: "spend_limit",
      targetId: l.id,
      detail: { scope: l.scope, scopeId: l.scopeId || null, period: l.period, limitUsd: l.limitUsd, spentUsd },
    });
}

/**
 * Whether a limit is already used up for `who` (no reservation): routines check this before starting a run, so a
 * routine over budget is skipped with the reason instead of starting and stopping at its first model call.
 */
export async function budgetBlock(tx: Tx, tenantId: string, who: SpendWho, now = new Date()): Promise<string | null> {
  const [s] = await tx
    .execute<{ spend_cap_usd: string | null; spent_usd: string; timezone: string | null; plan: string }>(
      sql`select spend_cap_usd, spent_usd, timezone, plan from tenant_settings where tenant_id = ${tenantId}`,
    )
    .then((r) => r.rows);
  if (s?.spend_cap_usd !== null && s && Number(s.spent_usd) >= Number(s.spend_cap_usd))
    return `Out of budget. ${aiUsedUpMessage(s.plan, Number(s.spend_cap_usd), loadConfig().appUrl)}`;
  const tz = s?.timezone || "UTC";
  for (const l of await applicable(tx, tenantId, who)) {
    const start = periodStart(l.period, now, tz);
    const [c] = await tx
      .select({ spent: spendCounters.spentUsd })
      .from(spendCounters)
      .where(
        and(
          eq(spendCounters.tenantId, tenantId),
          eq(spendCounters.limitId, l.id),
          eq(spendCounters.periodStart, start),
        ),
      );
    if (c && Number(c.spent) >= l.limitUsd)
      return `Out of budget. ${limitMessage(l.scope, l.period, l.limitUsd, periodEnd(l.period, start, tz)).replace(/^Paused: budget\. /, "")}`;
  }
  return null;
}

/**
 * Spend meter on tenant_settings plus the admin's limits, under the tenant's RLS context. reserve() locks the
 * tenant row (SELECT ... FOR UPDATE) so concurrent requests are serialised on the check.
 */
export class PgSpendMeter implements SpendMeter {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async reserve(tenantId: string, estimateUsd: number, who?: SpendWho): Promise<Reservation> {
    let hit: { error: SpendCapReachedError; limit?: LimitRow; start?: string; spent?: number } | null = null;
    const r = await withTenant(this.db, tenantId, async (tx) => {
      const r = await tx.execute<{
        spend_cap_usd: string | null;
        spent_usd: string;
        reserved_usd: string;
        timezone: string | null;
        plan: string;
      }>(
        sql`select spend_cap_usd, spent_usd, reserved_usd, timezone, plan from tenant_settings where tenant_id = ${tenantId} for update`,
      );
      const row = r.rows[0];
      if (!row) throw new Error("No tenant settings for this tenant");
      const cap = row.spend_cap_usd === null ? null : Number(row.spend_cap_usd);
      const spent = Number(row.spent_usd);
      const reserved = Number(row.reserved_usd);
      if (cap !== null && (spent >= cap || spent + reserved + estimateUsd > cap)) {
        const error = new SpendCapReachedError(cap, spent);
        // Inferazo Cloud: say what ran out and where to top up or upgrade (core plans.ts); on-prem has no cap.
        error.message = aiUsedUpMessage(row.plan, cap, loadConfig().appUrl);
        hit = { error };
        return null;
      }
      const tz = row.timezone || "UTC";
      const now = this.now();
      const holds: SpendHold[] = [];
      for (const l of await applicable(tx, tenantId, who)) {
        const start = periodStart(l.period, now, tz);
        const c = await counter(tx, tenantId, l.id, start);
        if (c.spent >= l.limitUsd || c.spent + c.reserved + estimateUsd > l.limitUsd) {
          const msg = limitMessage(l.scope, l.period, l.limitUsd, periodEnd(l.period, start, tz));
          hit = {
            error: new SpendLimitReachedError(
              { scope: l.scope, period: l.period, limitUsd: l.limitUsd, spentUsd: c.spent },
              msg,
            ),
            limit: l,
            start,
            spent: c.spent,
          };
          return null;
        }
        holds.push({ limitId: l.id, periodStart: start });
      }
      await tx.execute(
        sql`update tenant_settings set reserved_usd = reserved_usd + ${estimateUsd}, updated_at = now() where tenant_id = ${tenantId}`,
      );
      if (holds.length)
        for (const h of holds)
          await tx
            .update(spendCounters)
            .set({ reservedUsd: sql`${spendCounters.reservedUsd} + ${estimateUsd}`, updatedAt: new Date() })
            .where(
              and(
                eq(spendCounters.tenantId, tenantId),
                eq(spendCounters.limitId, h.limitId),
                eq(spendCounters.periodStart, h.periodStart),
              ),
            );
      return { tenantId, amountUsd: estimateUsd, who, holds } satisfies Reservation;
    });
    if (!r) {
      const h = hit as unknown as { error: SpendCapReachedError; limit?: LimitRow; start?: string; spent?: number };
      // The refusal is recorded in its own transaction (the check's was only read and locked).
      if (h.limit)
        await withTenant(this.db, tenantId, (tx) => alert(tx, tenantId, h.limit!, h.start!, "stopped", h.spent!)).catch(
          () => {},
        );
      throw h.error;
    }
    return r;
  }

  async settle(r: Reservation, u: UsageRecord): Promise<void> {
    await withTenant(this.db, r.tenantId, async (tx) => {
      await tx.execute(sql`update tenant_settings
        set reserved_usd = greatest(reserved_usd - ${r.amountUsd}, 0),
            spent_usd = spent_usd + ${u.costUsd}, updated_at = now()
        where tenant_id = ${r.tenantId}`);
      const holds = r.holds ?? [];
      if (holds.length) {
        const limits = await tx
          .select()
          .from(spendLimits)
          .where(
            and(
              eq(spendLimits.tenantId, r.tenantId),
              inArray(
                spendLimits.id,
                holds.map((h) => h.limitId),
              ),
            ),
          );
        for (const h of holds) {
          const [c] = await tx
            .update(spendCounters)
            .set({
              reservedUsd: sql`greatest(${spendCounters.reservedUsd} - ${r.amountUsd}, 0)`,
              spentUsd: sql`${spendCounters.spentUsd} + ${u.costUsd}`,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(spendCounters.tenantId, r.tenantId),
                eq(spendCounters.limitId, h.limitId),
                eq(spendCounters.periodStart, h.periodStart),
              ),
            )
            .returning({ spent: spendCounters.spentUsd });
          const l = limits.find((x) => x.id === h.limitId);
          if (!c || !l) continue;
          const row = {
            ...l,
            scope: l.scope as LimitScope,
            period: l.period as LimitPeriod,
            limitUsd: Number(l.limitUsd),
          };
          const spent = Number(c.spent);
          if (spent >= row.limitUsd) await alert(tx, r.tenantId, row, h.periodStart, "stopped", spent);
          else if (spent >= row.limitUsd * WARN_AT) await alert(tx, r.tenantId, row, h.periodStart, "warning", spent);
        }
      }
      await insertUsage(tx, r.tenantId, {
        ...u,
        botId: u.botId ?? r.who?.botId,
        userId: u.userId ?? r.who?.userId,
        runId: u.runId ?? r.who?.runId,
      });
    });
  }

  async release(r: Reservation): Promise<void> {
    await withTenant(this.db, r.tenantId, async (tx) => {
      await tx.execute(sql`update tenant_settings set reserved_usd = greatest(reserved_usd - ${r.amountUsd}, 0)
        where tenant_id = ${r.tenantId}`);
      for (const h of r.holds ?? [])
        await tx
          .update(spendCounters)
          .set({ reservedUsd: sql`greatest(${spendCounters.reservedUsd} - ${r.amountUsd}, 0)` })
          .where(
            and(
              eq(spendCounters.tenantId, r.tenantId),
              eq(spendCounters.limitId, h.limitId),
              eq(spendCounters.periodStart, h.periodStart),
            ),
          );
    });
  }

  /** A call to a model that costs nothing here (local): its tokens and time, at cost 0. */
  async record(u: UsageRecord): Promise<void> {
    await withTenant(this.db, u.tenantId, (tx) => insertUsage(tx, u.tenantId, u));
  }
}

async function insertUsage(tx: Tx, tenantId: string, u: UsageRecord) {
  await tx.insert(modelUsage).values({
    id: crypto.randomUUID(),
    tenantId,
    sourceKind: u.providerKind,
    model: u.model,
    provider: u.provider ?? null,
    generationId: u.generationId ?? null,
    promptTokens: u.promptTokens,
    completionTokens: u.completionTokens,
    costUsd: u.costUsd,
    botId: u.botId ?? null,
    userId: u.userId ?? null,
    runId: u.runId ?? null,
    durationMs: u.durationMs === undefined || u.durationMs === null ? null : Math.round(u.durationMs),
  });
}
