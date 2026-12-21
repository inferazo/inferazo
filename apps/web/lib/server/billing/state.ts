import { type BillingStatus, type Interval, limitsFor, type PaidPlanId } from "@inferazo/core";
import type { BillingEvent } from "./provider";

/**
 * The subscription state machine, pure (unit-tested without a database). States: trialing, active, past_due (7 days
 * of grace, core plans.ts accessOf), canceled (access to the period end), expired (read-only + export).
 *
 * Rules:
 * - Replays: the same (provider, event id) is applied once (billing_events, service.ts); here nothing changes twice
 *   anyway, because an event sets state rather than adding to it.
 * - Out of order: an event older than the newest one applied (lastEventAt) changes nothing ("ignored_old"), so a late
 *   "active" cannot undo a newer "canceled".
 * - An event carries only what it knows (a failed invoice knows only past_due): fields it leaves out keep their value.
 * - A new period start (renewal, upgrade, first payment) resets the month's AI usage counter (periodRolled).
 */
export interface SubState {
  subscriptionId: string | null;
  plan: PaidPlanId;
  interval: Interval;
  status: BillingStatus;
  periodStart: Date | null;
  periodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  seats: number;
  lastEventAt: Date | null;
}

export type ApplyResult =
  | { result: "applied"; next: SubState; periodRolled: boolean }
  | { result: "ignored_old" | "ignored_unknown"; next: SubState | null; periodRolled: false };

export function applyEvent(cur: SubState | null, ev: BillingEvent): ApplyResult {
  if (ev.kind !== "subscription") return { result: "ignored_unknown", next: cur, periodRolled: false };
  if (cur?.lastEventAt && ev.occurredAt.getTime() < cur.lastEventAt.getTime())
    return { result: "ignored_old", next: cur, periodRolled: false };
  if (!cur && (!ev.plan || !ev.status)) return { result: "ignored_unknown", next: null, periodRolled: false };
  const pick = <K extends keyof SubState>(k: K, v: SubState[K] | undefined | null, keepNull = false): SubState[K] =>
    v === undefined || (v === null && !keepNull) ? (cur?.[k] as SubState[K]) : (v as SubState[K]);
  const next: SubState = {
    subscriptionId: pick("subscriptionId", ev.subscriptionId) ?? null,
    plan: pick("plan", ev.plan),
    interval: pick("interval", ev.interval) ?? "month",
    status: pick("status", ev.status),
    periodStart: pick("periodStart", ev.periodStart) ?? null,
    periodEnd: pick("periodEnd", ev.periodEnd) ?? null,
    cancelAtPeriodEnd: pick("cancelAtPeriodEnd", ev.cancelAtPeriodEnd) ?? false,
    seats: Math.max(1, pick("seats", ev.seats) ?? 1),
    lastEventAt: ev.occurredAt,
  };
  if (next.status === "canceled") next.cancelAtPeriodEnd = false;
  const periodRolled =
    !!next.periodStart && (!cur?.periodStart || cur.periodStart.getTime() !== next.periodStart.getTime());
  return { result: "applied", next, periodRolled };
}

/** The tenant_settings columns that follow a subscription state. */
export function settingsFor(next: SubState, prev: { pastDueSince: Date | null }, at: Date) {
  return {
    plan: next.plan,
    planStatus: next.status,
    planInterval: next.interval,
    periodStart: next.periodStart,
    periodEnd: next.periodEnd,
    cancelAtPeriodEnd: next.cancelAtPeriodEnd,
    seats: next.seats,
    // Grace counts from the first failure, not from each retry's event.
    pastDueSince: next.status === "past_due" ? (prev.pastDueSince ?? at) : null,
  };
}

/** The month's AI usage cap: the plan's allowance (Team per seat) plus this month's AI top-ups. */
export function aiCapFor(plan: PaidPlanId, seats: number, aiTopupsUsd: number): number {
  return +(limitsFor(plan, seats).aiUsdPerMonth + aiTopupsUsd).toFixed(2);
}
