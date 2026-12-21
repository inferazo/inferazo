import { sendMail } from "@inferazo/auth";
import {
  accessOf,
  CHECKOUT_PLANS,
  type Interval,
  isPaidPlanId,
  limitsFor,
  loadConfig,
  meterPeriod,
  PLANS,
  PLANS_VERSION,
  priceOf,
  SYSTEM_TENANT,
  TOPUP_PACKS,
  tenantLogger,
} from "@inferazo/core";
import {
  billingEvents,
  billingSubscriptions,
  billingTopups,
  getDb,
  logActivity,
  member,
  type Tx,
  tenantSettings,
  user,
  withTenant,
} from "@inferazo/db";
import { and, eq, sql } from "drizzle-orm";
import { cloudDesksOn } from "../cloud-desks/host";
import type { TenantContext } from "../context";
import { computerUsage, entitlements, forgetEntitlements } from "../entitlements";
import { HttpError } from "../http";
import { db } from "../services";
import { FakeProvider } from "./fake";
import { KelviqProvider } from "./kelviq";
import type { BillingEvent, PaymentProvider } from "./provider";
import { aiCapFor, applyEvent, type SubState, settingsFor } from "./state";

/**
 * Inferazo Cloud billing (docs/cloud-plans.md): plan picker, checkout, top-ups, portal, cancel, webhooks, the Plan &
 * billing page's data and the trial-ending emails. Hosted service only: on an install every entry point says there is
 * nothing to buy (an install has no plan limits).
 *
 * BILLING_PROVIDER: kelviq (needs KELVIQ_API_KEY, KELVIQ_WEBHOOK_SECRET and KELVIQ_PLAN_*), fake (tests and
 * development; needs FAKE_BILLING_SECRET), or unset/off (the page shows plans; checkout says payments are not set up).
 */
const appUrl = () => loadConfig().appUrl.replace(/\/+$/, "");
const saas = () => loadConfig().mode === "saas";

const g = globalThis as { __izPay?: PaymentProvider | null; __izPayKind?: string };

export function paymentProvider(): PaymentProvider | null {
  const kind = process.env.BILLING_PROVIDER || (process.env.KELVIQ_API_KEY ? "kelviq" : "off");
  if (g.__izPayKind === kind && g.__izPay !== undefined) return g.__izPay;
  g.__izPayKind = kind;
  g.__izPay = kind === "kelviq" ? new KelviqProvider() : kind === "fake" ? new FakeProvider() : null;
  return g.__izPay;
}

function requireOwner(ctx: TenantContext) {
  if (ctx.role !== "owner" && ctx.role !== "admin")
    throw new HttpError(403, "Only the workspace's owner or an admin can change its plan", "forbidden");
}

function requireSaas() {
  if (!saas())
    throw new HttpError(404, "This server is your own install: it has no plans or limits to buy", "not_hosted");
}

function requireProvider(): PaymentProvider {
  const p = paymentProvider();
  if (!p) throw new HttpError(503, "Payments are not set up on this server yet", "billing_off");
  return p;
}

async function settingsRow(tx: Tx, tenantId: string) {
  const [s] = await tx.select().from(tenantSettings).where(eq(tenantSettings.tenantId, tenantId));
  if (!s) throw new HttpError(409, "Workspace settings are missing", "no_settings");
  return s;
}

/** Sum of this billing month's top-ups of a kind. */
async function topupSum(tx: Tx, tenantId: string, kind: string, periodStart: Date): Promise<number> {
  const [r] = await tx
    .select({ n: sql<number>`coalesce(sum(${billingTopups.amount}), 0)::float8` })
    .from(billingTopups)
    .where(
      and(
        eq(billingTopups.tenantId, tenantId),
        eq(billingTopups.kind, kind),
        eq(billingTopups.periodStart, periodStart),
      ),
    );
  return Number(r?.n ?? 0);
}

// ---------------------------------------------------------------------------------------------------------------
// The Plan & billing page

export async function billingOverview(ctx: TenantContext) {
  const cfg = loadConfig();
  if (cfg.mode !== "saas") return { mode: cfg.mode, hosted: false as const };
  const e = await entitlements(ctx.tenantId);
  const s = await withTenant(db(), ctx.tenantId, (tx) => settingsRow(tx, ctx.tenantId));
  const period = meterPeriod(e.state);
  const [hours, topups, sub] = await Promise.all([
    computerUsage(ctx.tenantId, e),
    withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .select()
        .from(billingTopups)
        .where(and(eq(billingTopups.tenantId, ctx.tenantId), eq(billingTopups.periodStart, period.start))),
    ),
    withTenant(db(), ctx.tenantId, (tx) =>
      tx.select().from(billingSubscriptions).where(eq(billingSubscriptions.tenantId, ctx.tenantId)),
    ).then((r) => r[0] ?? null),
  ]);
  const cap = s.spendCapUsd === null ? null : Number(s.spendCapUsd);
  return {
    mode: cfg.mode,
    hosted: true as const,
    plansVersion: PLANS_VERSION,
    plan: e.plan,
    planName:
      e.plan === "onprem"
        ? "Own server"
        : e.plan === "trial" && e.access.status !== "trialing"
          ? "No plan yet"
          : PLANS[e.plan].name,
    access: e.access,
    interval: s.planInterval,
    seats: s.seats,
    trialEndsAt: s.trialEndsAt,
    periodStart: period.start,
    periodEnd: period.end,
    renewsAt: s.planStatus === "active" && !s.cancelAtPeriodEnd ? s.periodEnd : null,
    cancelAtPeriodEnd: s.cancelAtPeriodEnd,
    deleteAfter: s.deleteAfter,
    limits: e.limits,
    usage: {
      ai: { usedUsd: +Number(s.spentUsd).toFixed(4), capUsd: cap },
      computer: {
        minutes: hours.minutes,
        hoursIncluded: hours.hours.included,
        hoursTopups: hours.hours.topups,
        hoursLeft: +hours.hours.left.toFixed(2),
        exhausted: hours.hours.exhausted,
      },
      // Desktops at once right now against the plan's number (computer-runtime.ts desktopsNow); null if not readable.
      desktops: await import("../computer-runtime").then((m) => m.desktopsNow(ctx.tenantId)).catch(() => null),
    },
    topups: topups.map((t) => ({ kind: t.kind, amount: Number(t.amount), at: t.createdAt })),
    packs: TOPUP_PACKS,
    plans: CHECKOUT_PLANS.map((id) => ({
      ...PLANS[id],
      monthly: priceOf(id, "month", PLANS[id].limits.seatsIncluded),
      yearly: priceOf(id, "year", PLANS[id].limits.seatsIncluded),
    })),
    payments: paymentProvider()?.name ?? null,
    hasSubscription: !!sub?.subscriptionId,
    canManage: ctx.role === "owner" || ctx.role === "admin",
    isOwner: ctx.role === "owner",
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Checkout, top-ups, portal, cancel

export async function startCheckout(ctx: TenantContext, b: { plan?: unknown; interval?: unknown; seats?: unknown }) {
  requireSaas();
  requireOwner(ctx);
  if (!isPaidPlanId(b.plan)) throw new HttpError(400, "Choose Personal, Pro, Team or Cloud desktops");
  // Never sell what is switched off: Cloud desktops only while the operator runs them (CLOUD_DESKS, cloud-desks/host.ts).
  if (b.plan === "desktops" && !cloudDesksOn())
    throw new HttpError(409, "Cloud desktops are not on sale yet. Choose Personal, Pro or Team.", "desktops_off");
  const interval: Interval = b.interval === "year" ? "year" : "month";
  const p = PLANS[b.plan].limits;
  const seats = Math.max(p.seatsIncluded, Math.min(500, Math.floor(Number(b.seats ?? p.seatsIncluded)) || 1));
  const members = await getDb(loadConfig().databaseUrl)
    .select({ n: sql<number>`count(*)::int` })
    .from(member)
    .where(eq(member.organizationId, ctx.tenantId));
  const count = members[0]?.n ?? 1;
  if (p.maxSeats !== null && count > p.maxSeats)
    throw new HttpError(
      409,
      `${PLANS[b.plan].name} is for ${p.maxSeats} member${p.maxSeats === 1 ? "" : "s"}; this workspace has ${count}. Choose Team, or remove members first.`,
      "too_many_members",
    );
  const { url, id } = await requireProvider().createCheckout({
    tenantId: ctx.tenantId,
    email: ctx.email,
    plan: b.plan,
    interval,
    seats: Math.max(seats, count),
    successUrl: `${appUrl()}/settings/billing?checkout=done`,
    cancelUrl: `${appUrl()}/settings/billing?checkout=canceled`,
  });
  await activity(ctx, "billing.checkout_start", id, { plan: b.plan, interval, seats });
  return { url };
}

export async function startTopup(ctx: TenantContext, b: { pack?: unknown }) {
  requireSaas();
  requireOwner(ctx);
  const pack = TOPUP_PACKS.find((p) => p.id === b.pack);
  if (!pack) throw new HttpError(400, "Unknown top-up");
  const e = await entitlements(ctx.tenantId);
  if (e.plan === "trial" || e.access.level !== "full")
    throw new HttpError(409, "Top-ups are for paid plans: choose a plan first", "plan_required");
  const { url, id } = await requireProvider().createTopupCheckout({
    tenantId: ctx.tenantId,
    email: ctx.email,
    packId: pack.id,
    successUrl: `${appUrl()}/settings/billing?topup=done`,
    cancelUrl: `${appUrl()}/settings/billing`,
  });
  await activity(ctx, "billing.topup_start", id, { pack: pack.id });
  return { url };
}

export async function portalLink(ctx: TenantContext) {
  requireSaas();
  requireOwner(ctx);
  const sub = await withTenant(db(), ctx.tenantId, (tx) =>
    tx.select().from(billingSubscriptions).where(eq(billingSubscriptions.tenantId, ctx.tenantId)),
  );
  if (!sub[0]) throw new HttpError(409, "There are no invoices yet: choose a plan first", "no_customer");
  return { url: await requireProvider().portalUrl(ctx.tenantId) };
}

async function subscriptionOf(tenantId: string) {
  const [sub] = await withTenant(db(), tenantId, (tx) =>
    tx.select().from(billingSubscriptions).where(eq(billingSubscriptions.tenantId, tenantId)),
  );
  if (!sub?.subscriptionId) throw new HttpError(409, "There is no subscription to change", "no_subscription");
  return sub as typeof sub & { subscriptionId: string };
}

/** Cancel at the end of the period paid for; the provider's webhook confirms. Access stays until then. */
export async function cancelPlan(ctx: TenantContext) {
  requireSaas();
  requireOwner(ctx);
  const sub = await subscriptionOf(ctx.tenantId);
  await requireProvider().cancelAtPeriodEnd(sub.subscriptionId);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx
      .update(tenantSettings)
      .set({ cancelAtPeriodEnd: true, updatedAt: new Date() })
      .where(eq(tenantSettings.tenantId, ctx.tenantId));
    await tx
      .update(billingSubscriptions)
      .set({ cancelAtPeriodEnd: true, updatedAt: new Date() })
      .where(eq(billingSubscriptions.tenantId, ctx.tenantId));
  });
  forgetEntitlements(ctx.tenantId);
  await activity(ctx, "billing.cancel", sub.subscriptionId, {});
  return { ok: true };
}

export async function resumePlan(ctx: TenantContext) {
  requireSaas();
  requireOwner(ctx);
  const sub = await subscriptionOf(ctx.tenantId);
  await requireProvider().resume(sub.subscriptionId);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx
      .update(tenantSettings)
      .set({ cancelAtPeriodEnd: false, updatedAt: new Date() })
      .where(eq(tenantSettings.tenantId, ctx.tenantId));
    await tx
      .update(billingSubscriptions)
      .set({ cancelAtPeriodEnd: false, updatedAt: new Date() })
      .where(eq(billingSubscriptions.tenantId, ctx.tenantId));
  });
  forgetEntitlements(ctx.tenantId);
  await activity(ctx, "billing.resume", sub.subscriptionId, {});
  return { ok: true };
}

async function activity(ctx: TenantContext, action: string, targetId: string, detail: Record<string, unknown>) {
  await withTenant(db(), ctx.tenantId, (tx) =>
    logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action,
      targetType: "billing",
      targetId,
      detail,
    }),
  ).catch(() => {});
}

// ---------------------------------------------------------------------------------------------------------------
// Webhooks

export type EventOutcome = "applied" | "duplicate" | "ignored_old" | "ignored_unknown" | "no_tenant";

/** Check, record once, apply. Returns each event's outcome. Throws WebhookSignatureError on a bad signature. */
export async function receiveWebhook(providerName: string, rawBody: string, headers: Headers) {
  if (!saas()) throw new HttpError(404, "Not found");
  const p = paymentProvider();
  if (!p || p.name !== providerName) throw new HttpError(404, "Not found");
  const events = p.parseWebhook(rawBody, headers);
  const out: { id: string; outcome: EventOutcome }[] = [];
  for (const ev of events) out.push({ id: ev.id, outcome: await applyBillingEvent(ev) });
  return out;
}

async function tenantOf(ev: BillingEvent): Promise<string | null> {
  const ok = async (t: string) =>
    !!(await withTenant(db(), t, (tx) =>
      tx.select({ t: tenantSettings.tenantId }).from(tenantSettings).where(eq(tenantSettings.tenantId, t)),
    ).then((r) => r[0]));
  if (ev.tenantId && /^[\w-]{1,128}$/.test(ev.tenantId) && (await ok(ev.tenantId))) return ev.tenantId;
  if (ev.subscriptionId) {
    const r = await db().execute<{ tenant_id: string }>(
      sql`select tenant_id from billing_tenant_by_subscription(${ev.subscriptionId})`,
    );
    if (r.rows[0]) return r.rows[0].tenant_id;
  }
  return null;
}

/** Apply one verified event exactly once (by provider + event id). */
export async function applyBillingEvent(ev: BillingEvent): Promise<EventOutcome> {
  const inserted = await db()
    .insert(billingEvents)
    .values({ provider: ev.provider, eventId: ev.id, type: ev.type.slice(0, 80), occurredAt: ev.occurredAt })
    .onConflictDoNothing()
    .returning({ id: billingEvents.eventId });
  if (inserted.length === 0) return "duplicate";
  try {
    let outcome: EventOutcome;
    const tenantId = ev.kind === "ignore" ? null : await tenantOf(ev);
    if (ev.kind === "ignore") outcome = "ignored_unknown";
    else if (!tenantId) outcome = "no_tenant";
    else if (ev.kind === "topup") outcome = await applyTopup(tenantId, ev);
    else outcome = await applySubscription(tenantId, ev);
    await db()
      .update(billingEvents)
      .set({ result: outcome, tenantId })
      .where(and(eq(billingEvents.provider, ev.provider), eq(billingEvents.eventId, ev.id)));
    if (tenantId) forgetEntitlements(tenantId);
    return outcome;
  } catch (e) {
    // Not applied: forget the event so the provider's retry applies it.
    await db()
      .delete(billingEvents)
      .where(and(eq(billingEvents.provider, ev.provider), eq(billingEvents.eventId, ev.id)))
      .catch(() => {});
    throw e;
  }
}

async function applySubscription(tenantId: string, ev: BillingEvent): Promise<EventOutcome> {
  return withTenant(db(), tenantId, async (tx) => {
    const [row] = await tx
      .select()
      .from(billingSubscriptions)
      .where(eq(billingSubscriptions.tenantId, tenantId))
      .for("update");
    const cur: SubState | null =
      row && isPaidPlanId(row.plan)
        ? {
            subscriptionId: row.subscriptionId,
            plan: row.plan,
            interval: row.interval === "year" ? "year" : "month",
            status: row.status as SubState["status"],
            periodStart: row.currentPeriodStart,
            periodEnd: row.currentPeriodEnd,
            cancelAtPeriodEnd: row.cancelAtPeriodEnd,
            seats: row.seats,
            lastEventAt: row.lastEventAt,
          }
        : null;
    const r = applyEvent(cur, ev);
    if (r.result !== "applied") return r.result;
    const n = r.next;
    const values = {
      provider: ev.provider,
      customerId: tenantId,
      subscriptionId: n.subscriptionId,
      plan: n.plan,
      interval: n.interval,
      status: n.status,
      currentPeriodStart: n.periodStart,
      currentPeriodEnd: n.periodEnd,
      cancelAtPeriodEnd: n.cancelAtPeriodEnd,
      seats: n.seats,
      lastEventAt: n.lastEventAt,
      updatedAt: new Date(),
    };
    await tx
      .insert(billingSubscriptions)
      .values({ tenantId, ...values })
      .onConflictDoUpdate({ target: billingSubscriptions.tenantId, set: values });
    const s = await settingsRow(tx, tenantId);
    const patch = settingsFor(n, { pastDueSince: s.pastDueSince }, ev.occurredAt);
    const periodStart = n.periodStart ?? meterPeriod({ plan: n.plan }).start;
    const aiTopups = await topupSum(tx, tenantId, "ai_usd", periodStart);
    await tx
      .update(tenantSettings)
      .set({
        ...patch,
        spendCapUsd: aiCapFor(n.plan, n.seats, aiTopups),
        // A new billing month starts the month's AI usage from zero (model_usage keeps the history).
        ...(r.periodRolled ? { spentUsd: 0 } : {}),
        updatedAt: new Date(),
      })
      .where(eq(tenantSettings.tenantId, tenantId));
    await logActivity(tx, {
      tenantId,
      actorId: null,
      actorEmail: null,
      action: "billing.subscription",
      targetType: "billing",
      targetId: n.subscriptionId ?? tenantId,
      detail: { event: ev.type, plan: n.plan, status: n.status, interval: n.interval, seats: n.seats },
    });
    return "applied" as const;
  });
}

async function applyTopup(tenantId: string, ev: BillingEvent): Promise<EventOutcome> {
  const pack = TOPUP_PACKS.find((p) => p.id === ev.topup?.packId);
  if (!pack || !ev.topup) return "ignored_unknown";
  return withTenant(db(), tenantId, async (tx) => {
    const s = await settingsRow(tx, tenantId);
    const period = meterPeriod(s);
    const added = await tx
      .insert(billingTopups)
      .values({
        id: crypto.randomUUID(),
        tenantId,
        kind: pack.kind,
        amount: pack.amount,
        priceUsd: pack.priceUsd,
        periodStart: period.start,
        periodEnd: period.end,
        providerRef: ev.topup!.ref.slice(0, 200),
      })
      .onConflictDoNothing()
      .returning({ id: billingTopups.id });
    if (added.length === 0) return "duplicate" as const;
    if (pack.kind === "ai_usd" && s.spendCapUsd !== null)
      await tx
        .update(tenantSettings)
        .set({ spendCapUsd: sql`${tenantSettings.spendCapUsd} + ${pack.amount}`, updatedAt: new Date() })
        .where(eq(tenantSettings.tenantId, tenantId));
    await logActivity(tx, {
      tenantId,
      actorId: null,
      actorEmail: null,
      action: "billing.topup",
      targetType: "billing",
      targetId: ev.topup!.ref.slice(0, 200),
      detail: { pack: pack.id, kind: pack.kind, amount: pack.amount },
    });
    return "applied" as const;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Trial-ending emails (3 days and 1 day before), through the app's mail path

/** Which reminder is due for a trial ending at `ends` (pure). */
export function reminderDue(ends: Date, sent: string[], now = new Date()): "3d" | "1d" | null {
  const left = ends.getTime() - now.getTime();
  if (left <= 0) return null;
  if (left <= 86_400_000 + 3_600_000 && !sent.includes("1d")) return "1d";
  if (left <= 3 * 86_400_000 + 3_600_000 && !sent.includes("3d") && !sent.includes("1d")) return "3d";
  return null;
}

export async function trialReminderTick(now = new Date()): Promise<number> {
  if (!saas()) return 0;
  const rows = (await db().execute<{ tenant_id: string }>(sql`select tenant_id from trial_reminder_tenants()`)).rows;
  let sent = 0;
  for (const { tenant_id: tenantId } of rows) {
    const due = await withTenant(db(), tenantId, async (tx) => {
      const s = await settingsRow(tx, tenantId);
      if (s.plan !== "trial" || !s.trialEndsAt) return null;
      const which = reminderDue(s.trialEndsAt, s.trialReminders, now);
      if (!which) return null;
      // Claim it first, so two web servers never send the same reminder twice.
      const claimed = await tx
        .update(tenantSettings)
        .set({ trialReminders: [...s.trialReminders, which] })
        .where(and(eq(tenantSettings.tenantId, tenantId), sql`not (${tenantSettings.trialReminders} ? ${which})`))
        .returning({ t: tenantSettings.tenantId });
      return claimed.length ? { which, ends: s.trialEndsAt } : null;
    });
    if (!due) continue;
    const owners = await getDb(loadConfig().databaseUrl)
      .select({ email: user.email, role: member.role })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(eq(member.organizationId, tenantId));
    const n = Math.max(1, Math.ceil((due.ends.getTime() - now.getTime()) / 86_400_000));
    const days = n <= 1 ? "tomorrow" : `in ${n} days`;
    for (const o of owners.filter((x) => x.role === "owner" || x.role === "admin"))
      await sendMail({
        to: o.email,
        tenantId,
        subject: `Your Inferazo trial ends ${days}`,
        text: [
          `Your Inferazo Cloud trial ends ${days} (${due.ends.toUTCString()}).`,
          "",
          "After that your workspace is read-only: you can still open and export everything, but bots stop.",
          `Choose a plan to keep your bots working: ${appUrl()}/settings/billing`,
          `Or move it to your own server, free forever: ${appUrl()}/settings/billing#move`,
          "",
        ].join("\n"),
      }).catch((e) => tenantLogger(tenantId).warn("trial reminder failed", { error: (e as Error).message }));
    sent++;
  }
  return sent;
}

const t = globalThis as { __izBillingTimer?: ReturnType<typeof setInterval> };

/** Trial reminders and due account deletions, every few minutes (instrumentation.ts). Hosted service only. */
export function startBillingLoop() {
  if (!saas() || process.env.BILLING_LOOP === "0" || t.__izBillingTimer) return;
  let running = false;
  t.__izBillingTimer = setInterval(
    () => {
      if (running) return;
      running = true;
      Promise.all([
        trialReminderTick(),
        import("./account").then((m) => m.deletionTick()),
        import("../cloud-desks/host").then((m) => m.sweepCloudDesks()),
      ])
        .catch((e) => tenantLogger(SYSTEM_TENANT).warn("billing tick failed", { error: (e as Error).message }))
        .finally(() => {
          running = false;
        });
    },
    Number(process.env.BILLING_LOOP_MS ?? 300_000),
  );
  t.__izBillingTimer.unref();
}

/** Inferazo Cloud and plans in one line for /api/me. */
export function planSummary(s: typeof tenantSettings.$inferSelect) {
  const a = accessOf(s);
  return {
    access: a.level,
    accessReason: a.reason ?? null,
    limits: saas() ? limitsFor(a.plan === "onprem" ? "trial" : a.plan, s.seats) : null,
  };
}
