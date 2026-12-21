import {
  type Access,
  accessOf,
  allowance,
  computerMinutes,
  hoursUsedUpMessage,
  limitsFor,
  loadConfig,
  meterPeriod,
  type PlanId,
  type PlanLimits,
  type PlanState,
  planOf,
} from "@inferazo/core";
import {
  billingTopups,
  bots,
  cloudDeskRuns,
  computerSessions,
  getDb,
  member,
  routines,
  systemScope,
  type Tx,
  tenantSettings,
  withTenant,
} from "@inferazo/db";
import { and, eq, gte, isNull, lt, or, sql } from "drizzle-orm";
import { HttpError } from "./http";
import { db } from "./services";

/**
 * What a workspace may do: one lookup (plan -> limits) instead of scattered `INFERAZO_MODE === "saas"` checks where
 * those gate features or limits (docs/cloud-plans.md). Security floors (egress blocks, private-address refusals,
 * hard-floor approvals, CAPTCHA hand-off) are NOT here: they are the same for every plan and stay where they are.
 *
 * - An install on the customer's own server (INFERAZO_MODE != saas): plan "onprem", limits null = unlimited, every
 *   feature on, exactly as before plans.
 * - The hosted service: the tenant's plan (trial, personal, pro, team) from tenant_settings, its limits (core
 *   plans.ts, Team per seat), and its access (full, or read-only after the trial or plan ended).
 *
 * Cached per workspace for a few seconds (CACHE_MS): plan changes come from webhooks and are rare; billing code
 * calls forgetEntitlements() after it writes.
 */
export interface Entitlements {
  mode: "saas" | "onprem";
  plan: PlanId | "onprem";
  access: Access;
  /** null = unlimited (an install). */
  limits: PlanLimits | null;
  /** Feature switches, true on an install. */
  vault: boolean;
  savedLogins: boolean;
  botEmail: boolean;
  relay: boolean;
  /** Content encryption with the workspace's own key (Vault/OpenBao Transit). Hosted: Team plan. */
  byok: boolean;
  state: PlanState & { spendCapUsd: number | null; spentUsd: number };
}

const CACHE_MS = 5_000;
const g = globalThis as { __izEnt?: Map<string, { at: number; e: Entitlements }> };
const cache = () => {
  g.__izEnt ??= new Map();
  return g.__izEnt;
};

export function forgetEntitlements(tenantId?: string) {
  if (tenantId) cache().delete(tenantId);
  else cache().clear();
}

/** Pure: entitlements from the settings row (tests call it directly). */
export function entitlementsOf(
  s: typeof tenantSettings.$inferSelect | (PlanState & { spendCapUsd?: number | null; spentUsd?: number }),
  mode: "saas" | "onprem" = loadConfig().mode,
  now = new Date(),
): Entitlements {
  const state = {
    plan: s.plan,
    planStatus: "planStatus" in s ? s.planStatus : null,
    trialEndsAt: s.trialEndsAt ?? null,
    periodStart: "periodStart" in s ? s.periodStart : null,
    periodEnd: "periodEnd" in s ? s.periodEnd : null,
    pastDueSince: "pastDueSince" in s ? s.pastDueSince : null,
    seats: "seats" in s ? s.seats : 1,
    spendCapUsd: s.spendCapUsd === undefined || s.spendCapUsd === null ? null : Number(s.spendCapUsd),
    spentUsd: Number(s.spentUsd ?? 0),
  };
  if (mode !== "saas")
    return {
      mode,
      plan: "onprem",
      access: { plan: "onprem", level: "full", status: "onprem" },
      limits: null,
      vault: true,
      savedLogins: true,
      botEmail: true,
      relay: true,
      byok: true,
      state,
    };
  const p = planOf(s.plan);
  const plan: PlanId = p === "onprem" ? "trial" : p;
  const limits = limitsFor(plan, state.seats ?? 1);
  const access = accessOf({ ...state, plan }, now);
  const full = access.level === "full";
  return {
    mode,
    plan,
    access,
    limits,
    vault: limits.vault && full,
    savedLogins: limits.vault && full,
    botEmail: limits.botEmail && full,
    relay: limits.relay,
    byok: limits.byok && full,
    state,
  };
}

export async function entitlementsTx(tx: Tx, tenantId: string): Promise<Entitlements> {
  const [s] = await tx.select().from(tenantSettings).where(eq(tenantSettings.tenantId, tenantId));
  if (!s) throw new HttpError(409, "Workspace settings are missing", "no_settings");
  return entitlementsOf(s);
}

/** The workspace's entitlements (cached a few seconds). On an install this reads nothing. */
export async function entitlements(tenantId: string): Promise<Entitlements> {
  if (loadConfig().mode !== "saas")
    return entitlementsOf({ plan: "onprem", spentUsd: 0, spendCapUsd: null } as PlanState, "onprem");
  const hit = cache().get(tenantId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.e;
  const e = await withTenant(db(), tenantId, (tx) => entitlementsTx(tx, tenantId));
  cache().set(tenantId, { at: Date.now(), e });
  return e;
}

const billingUrl = () => `${loadConfig().appUrl.replace(/\/+$/, "")}/settings/billing`;

/** Refuse when the workspace is read-only (trial or plan ended): runs, uploads and edits. Reading and export go on. */
export function assertFullAccess(e: Entitlements): void {
  if (e.access.level === "full") return;
  throw new HttpError(402, `${e.access.reason} ${billingUrl()}`, e.access.code ?? "plan_ended");
}

/** Refuse a feature the plan does not include, with the upgrade link. */
export function assertFeature(e: Entitlements, what: "vault" | "savedLogins" | "botEmail", label: string): void {
  if (e[what]) return;
  if (e.access.level !== "full") assertFullAccess(e);
  throw new HttpError(
    403,
    `${label} ${e.plan === "trial" ? "is not part of the free trial" : "is not part of your plan"}. Upgrade at ${billingUrl()}, or run Inferazo on your own server.`,
    "upgrade_required",
  );
}

/** Refuse when a counted thing (bots, routines, members) is at the plan's limit. */
export function assertUnder(e: Entitlements, what: "bots" | "routines" | "maxSeats", count: number, label: string) {
  const max = e.limits?.[what];
  if (max === null || max === undefined) return;
  if (count >= max)
    throw new HttpError(
      403,
      `Your plan allows ${max} ${label}. Upgrade at ${billingUrl()} to add more.`,
      "plan_limit_reached",
    );
}

// ---------------------------------------------------------------------------------------------------------------
// Metering: computer time

/** Computer minutes the workspace used in its current billing month, and its allowance (hours). */
export async function computerUsage(tenantId: string, e?: Entitlements, now = new Date()) {
  const ent = e ?? (await entitlements(tenantId));
  const period = meterPeriod(ent.state, now);
  // Every space's computers count (the allowance is the workspace's), so this reads as a system task.
  const { sessions, topupHours } = await systemScope(() =>
    withTenant(db(), tenantId, async (tx) => {
      const sessions = await tx
        .select({ startedAt: computerSessions.createdAt, finishedAt: computerSessions.finishedAt })
        .from(computerSessions)
        .where(
          and(
            eq(computerSessions.tenantId, tenantId),
            lt(computerSessions.createdAt, period.end),
            or(isNull(computerSessions.finishedAt), gte(computerSessions.finishedAt, period.start)),
            // A queued task has not used a desktop yet.
            sql`${computerSessions.status} <> 'queued'`,
          ),
        );
      const [t] = await tx
        .select({ h: sql<number>`coalesce(sum(${billingTopups.amount}), 0)::float8` })
        .from(billingTopups)
        .where(
          and(
            eq(billingTopups.tenantId, tenantId),
            eq(billingTopups.kind, "computer_hours"),
            eq(billingTopups.periodStart, period.start),
          ),
        );
      // Cloud desktops rented by linked servers (docs/cloud-desktops.md) use the same allowance.
      const cloud = await tx
        .select({ startedAt: cloudDeskRuns.startedAt, finishedAt: cloudDeskRuns.endedAt })
        .from(cloudDeskRuns)
        .where(
          and(
            eq(cloudDeskRuns.tenantId, tenantId),
            lt(cloudDeskRuns.startedAt, period.end),
            or(isNull(cloudDeskRuns.endedAt), gte(cloudDeskRuns.endedAt, period.start)),
          ),
        );
      return { sessions: [...sessions, ...cloud], topupHours: Number(t?.h ?? 0) };
    }),
  );
  const minutes = computerMinutes(sessions, period.start, period.end, now);
  const included = ent.limits ? ent.limits.computerHoursPerMonth : Number.POSITIVE_INFINITY;
  return { period, minutes, hours: allowance(included, topupHours, minutes / 60) };
}

/**
 * Before a desktop starts: refuse when the plan's month of computer-hours (plus top-ups) is used up, or the workspace
 * is read-only. On an install, nothing is counted. A task already running finishes (at most the session limit over).
 */
export async function assertComputerTime(tenantId: string): Promise<void> {
  const e = await entitlements(tenantId);
  if (e.mode !== "saas") return;
  assertFullAccess(e);
  const u = await computerUsage(tenantId, e);
  if (u.hours.exhausted)
    throw new HttpError(
      402,
      hoursUsedUpMessage(e.plan, +(u.hours.included + u.hours.topups).toFixed(2), loadConfig().appUrl),
      "computer_hours_used_up",
    );
}

/** Desktops this workspace may run at once (null = no own limit; the server's cap still applies). */
export async function desktopLimit(tenantId: string): Promise<number | null> {
  const e = await entitlements(tenantId);
  return e.limits ? e.limits.concurrentDesktops : null;
}

/** Files kept on one bot computer: the plan's storage on a paid plan, else the runtime's cap (trial 1 GB, install). */
export async function homeCapFor(tenantId: string, fallbackBytes: number): Promise<number> {
  const e = await entitlements(tenantId);
  if (!e.limits || e.plan === "trial") return fallbackBytes;
  return e.limits.storageGb * 1024 * 1024 * 1024;
}

/** Before adding a bot, routine or member: refuse at the plan's limit (Inferazo Cloud; nothing on an install). */
export async function assertPlanRoomFor(tenantId: string, what: "bots" | "routines" | "maxSeats"): Promise<void> {
  const e = await entitlements(tenantId);
  if (e.mode !== "saas" || !e.limits) return;
  assertFullAccess(e);
  const max = e.limits[what];
  if (max === null) return;
  let n = 0;
  if (what === "maxSeats") {
    const [r] = await getDb(loadConfig().databaseUrl)
      .select({ n: sql<number>`count(*)::int` })
      .from(member)
      .where(eq(member.organizationId, tenantId));
    n = r?.n ?? 0;
  } else {
    const table = what === "bots" ? bots : routines;
    // Every space's rows count (the limit is the workspace's).
    const [r] = await systemScope(() =>
      withTenant(db(), tenantId, (tx) =>
        tx.select({ n: sql<number>`count(*)::int` }).from(table).where(eq(table.tenantId, tenantId)),
      ),
    );
    n = r?.n ?? 0;
  }
  assertUnder(e, what, n, what === "maxSeats" ? "members" : what);
}

/** The line above every page of a hosted workspace: read-only, payment failing, trial or plan ending soon. */
export function planBanner(
  s: typeof tenantSettings.$inferSelect,
  now = new Date(),
): { text: string; urgent: boolean } | null {
  const a = accessOf(s, now);
  if (s.deleteAfter)
    return { text: `This workspace will be deleted on ${s.deleteAfter.toUTCString().slice(0, 16)}.`, urgent: true };
  if (a.level === "read_only") return { text: a.reason ?? "This workspace is read-only.", urgent: true };
  if (a.status === "past_due")
    return { text: "The last payment did not go through: bots stop after 7 days.", urgent: true };
  const left = a.until ? a.until.getTime() - now.getTime() : Number.POSITIVE_INFINITY;
  if (a.plan === "trial" && left < 3 * 86_400_000)
    return { text: `Your free trial ends in ${Math.max(1, Math.ceil(left / 86_400_000))} day(s).`, urgent: false };
  if (a.status === "canceled" && left < 7 * 86_400_000)
    return { text: "Your plan is canceled and ends within a week.", urgent: false };
  return null;
}
