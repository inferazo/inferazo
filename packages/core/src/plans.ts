/**
 * Inferazo Cloud plans, in code and versioned (like apps/web/lib/packs.ts). Read by the public /pricing page, the
 * Plan & billing settings page, entitlements (apps/web/lib/server/entitlements.ts), the spend meter's "used up"
 * message and the billing webhooks. Pure data and helpers only (no server imports), so client pages can read it.
 *
 * Only the hosted service (INFERAZO_MODE=saas) has plans. An install on the customer's own server is "onprem":
 * unlimited, nothing here applies to it.
 *
 * ============================================================================================================
 * PLACEHOLDER PRICES AND ALLOWANCES. Change them here (and nowhere else), then bump PLANS_VERSION.
 * Each Kelviq plan identifier is read from an env var (KELVIQ_PLAN_<ID>), never written here.
 * ============================================================================================================
 */

export const PLANS_VERSION = "2026.12.21";

export type PlanId = "trial" | "personal" | "pro" | "team" | "desktops";
export type PaidPlanId = Exclude<PlanId, "trial">;
export type Interval = "month" | "year";

export interface PlanLimits {
  /** Included AI usage per billing month: USD of model cost at our cost basis (OpenRouter's price to us). */
  aiUsdPerMonth: number;
  /** Bot computer time per billing month, in hours (desktop minutes are metered). */
  computerHoursPerMonth: number;
  /** Desktops running at once for this workspace (the server's own cap COMPUTERS_MAX_RUNNING also applies). */
  concurrentDesktops: number;
  /** Bots in the workspace; null = no limit. */
  bots: number | null;
  /** Members included in the price (Team adds paid seats on top). */
  seatsIncluded: number;
  /** Most members; null = no limit. */
  maxSeats: number | null;
  /** Files kept on each bot computer and in the Library, in GB. */
  storageGb: number;
  /** Bot email addresses (still needs the operator's mail service: BOTMAIL_IN_SAAS + the Resend secret). */
  botEmail: boolean;
  /** Most sends a bot may make a day through its computer (the admin may set lower). */
  sendsPerDay: number;
  /** Vault and saved logins on bots' computers. */
  vault: boolean;
  /** Route the bot's browsing through the person's own connection (Inferazo Connect relay). */
  relay: boolean;
  /** Routines (scheduled bots); null = no limit. */
  routines: number | null;
  /**
   * Your own key for content encryption (docs/security/encryption-at-rest.md): chats, files and memory are encrypted
   * under a key in the workspace's own Vault/OpenBao Transit, unwrapped per request. Every plan is encrypted with the
   * service's master key either way.
   */
  byok: boolean;
}

export interface PlanDef {
  id: PlanId;
  name: string;
  tagline: string;
  /** USD a month, billed monthly. Trial: 0. */
  monthlyUsd: number;
  /** USD a year, billed yearly: 10 x monthly (two months free). */
  yearlyUsd: number;
  /** Team: USD a month for each member beyond seatsIncluded (yearly: 10 x). */
  perSeatMonthlyUsd?: number;
  /** Trial only: how many days. */
  days?: number;
  limits: PlanLimits;
  /** The plan's lines on /pricing. */
  highlights: string[];
}

const yearly = (m: number) => m * 10;

export const PLANS: Record<PlanId, PlanDef> = {
  trial: {
    id: "trial",
    name: "Trial",
    tagline: "Try it free for 7 days",
    monthlyUsd: 0,
    yearlyUsd: 0,
    days: 7,
    limits: {
      aiUsdPerMonth: 2,
      computerHoursPerMonth: 5,
      // Same as before plans: Inferazo Cloud's whole server runs 2 desktops (COMPUTERS_MAX_RUNNING).
      concurrentDesktops: 2,
      bots: 25,
      seatsIncluded: 3,
      maxSeats: 3,
      storageGb: 1,
      // As before plans: bot email in the trial only when the operator switched it on (BOTMAIL_IN_SAAS).
      botEmail: true,
      sendsPerDay: 10,
      vault: false,
      relay: true,
      routines: 3,
      byok: false,
    },
    highlights: ["Public websites only", "No saved logins", "Read-only after 7 days, export any time"],
  },
  personal: {
    id: "personal",
    name: "Personal",
    tagline: "One person and their bots",
    monthlyUsd: 12,
    yearlyUsd: yearly(12),
    limits: {
      aiUsdPerMonth: 6,
      computerHoursPerMonth: 30,
      concurrentDesktops: 1,
      bots: 25,
      seatsIncluded: 1,
      maxSeats: 1,
      storageGb: 10,
      botEmail: true,
      sendsPerDay: 40,
      vault: true,
      relay: true,
      routines: 20,
      byok: false,
    },
    highlights: ["Vault and saved logins", "Bot email addresses"],
  },
  pro: {
    id: "pro",
    name: "Pro",
    tagline: "Bots that work all day",
    monthlyUsd: 39,
    yearlyUsd: yearly(39),
    limits: {
      aiUsdPerMonth: 24,
      computerHoursPerMonth: 120,
      concurrentDesktops: 2,
      bots: 100,
      seatsIncluded: 1,
      maxSeats: 1,
      storageGb: 50,
      botEmail: true,
      sendsPerDay: 100,
      vault: true,
      relay: true,
      routines: null,
      byok: false,
    },
    highlights: ["Unlimited routines", "Vault and saved logins", "Bot email addresses"],
  },
  team: {
    id: "team",
    name: "Team",
    tagline: "Shared bots for a team",
    monthlyUsd: 89,
    yearlyUsd: yearly(89),
    perSeatMonthlyUsd: 15,
    limits: {
      aiUsdPerMonth: 54,
      computerHoursPerMonth: 250,
      concurrentDesktops: 4,
      bots: null,
      seatsIncluded: 3,
      maxSeats: null,
      storageGb: 200,
      botEmail: true,
      sendsPerDay: 200,
      vault: true,
      relay: true,
      routines: null,
      byok: true,
    },
    highlights: ["3 members included, more per seat", "Shared bots and Vault", "Your own encryption key"],
  },
  // The "Cloud desktops" add-on as a plan of its own: an account for people who run Inferazo on their own server
  // and rent bot desktops here (docs/cloud-desktops.md). No hosted bots or AI: their server does that.
  desktops: {
    id: "desktops",
    name: "Cloud desktops",
    tagline: "Desktops for bots on your own server",
    monthlyUsd: 10,
    yearlyUsd: yearly(10),
    limits: {
      aiUsdPerMonth: 0,
      computerHoursPerMonth: 30,
      concurrentDesktops: 2,
      bots: 0,
      seatsIncluded: 1,
      maxSeats: 3,
      storageGb: 5,
      botEmail: false,
      sendsPerDay: 40,
      vault: false,
      relay: false,
      routines: 0,
      byok: false,
    },
    highlights: ["Chats, files and models stay on your server"],
  },
};

/**
 * The most desktops at once any plan sells. The desk host's own per-workspace backstop (apps/desk-host,
 * DESK_HOST_PER_TENANT) and the docker proxy's (DOCKER_PROXY_DESK_PER_TENANT) default to this, so they never refuse
 * what a plan sold; each plan's own number is enforced by the web app (computer-runtime.ts claimSlotFor).
 */
export const MAX_PLAN_DESKTOPS = 4;

/**
 * The lines on a plan's card (Settings > Plan & billing): its computer-hours, AI usage and desktops from the limits,
 * then the highlights. A highlight that repeats a limit line is left out, so no card says the same thing twice.
 */
export function planCardLines(plan: PlanDef): string[] {
  const l = plan.limits;
  const lines = [
    `${l.computerHoursPerMonth} computer-hours a month`,
    `$${Number.isInteger(l.aiUsdPerMonth) ? l.aiUsdPerMonth : l.aiUsdPerMonth.toFixed(2)} of AI usage a month`,
    `${l.concurrentDesktops} desktop${l.concurrentDesktops === 1 ? "" : "s"} at once`,
    ...plan.highlights,
  ];
  const seen = new Set<string>();
  return lines.filter((x) => {
    const k = x.trim().toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** What each extra Team seat adds to the month's allowances. */
export const SEAT_ADDS = { aiUsdPerMonth: 10, computerHoursPerMonth: 30 } as const;

export type TopupKind = "ai_usd" | "computer_hours";

export interface TopupPack {
  id: string;
  kind: TopupKind;
  /** USD of AI usage, or computer-hours. */
  amount: number;
  priceUsd: number;
  label: string;
}

/**
 * Prepaid top-ups (never silent post-paid). A top-up adds to the current billing month and lapses at its end.
 * PLACEHOLDER prices.
 */
export const TOPUP_PACKS: TopupPack[] = [
  { id: "hours20", kind: "computer_hours", amount: 20, priceUsd: 8, label: "+20 computer-hours" },
  { id: "ai10", kind: "ai_usd", amount: 10, priceUsd: 12, label: "+$10 AI usage" },
];

/**
 * "Cloud desktops" for an install on the customer's own server: bots there get a desktop on our cloud (docs/cloud-
 * desktops.md). The "desktops" plan above (Kelviq plan KELVIQ_PLAN_DESKTOPS); every paid plan may link servers
 * too, sharing its computer-hours. PLACEHOLDER price and allowance.
 */
export const CLOUD_DESKTOPS = {
  id: "desktops",
  name: "Cloud desktops",
  monthlyUsd: 10,
  yearlyUsd: yearly(10),
  computerHoursPerMonth: 30,
  concurrentDesktops: 2,
  sendsPerDay: 40,
} as const;

/** Workspace plans (the plan picker and /pricing table). */
export const PAID_PLANS: PaidPlanId[] = ["personal", "pro", "team"];
/** Everything a checkout may sell as a subscription: the workspace plans and the Cloud desktops account. */
export const CHECKOUT_PLANS: PaidPlanId[] = ["personal", "pro", "team", "desktops"];

export const isPlanId = (v: unknown): v is PlanId => typeof v === "string" && v in PLANS;
export const isPaidPlanId = (v: unknown): v is PaidPlanId => isPlanId(v) && v !== "trial";

/** Price of a plan for a number of members and an interval. */
export function priceOf(plan: PaidPlanId, interval: Interval, seats = 1): number {
  const p = PLANS[plan];
  const extra = Math.max(0, seats - p.limits.seatsIncluded) * (p.perSeatMonthlyUsd ?? 0);
  const month = p.monthlyUsd + extra;
  return interval === "year" ? yearly(month) : month;
}

/** A plan's allowances for a number of members (Team grows per seat). */
export function limitsFor(plan: PlanId, seats = 1): PlanLimits {
  const l = PLANS[plan].limits;
  const extra = plan === "team" ? Math.max(0, seats - l.seatsIncluded) : 0;
  return {
    ...l,
    aiUsdPerMonth: l.aiUsdPerMonth + extra * SEAT_ADDS.aiUsdPerMonth,
    computerHoursPerMonth: l.computerHoursPerMonth + extra * SEAT_ADDS.computerHoursPerMonth,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Subscription state and access

/** trialing | active | past_due (7 days grace) | canceled (access to the period end) | expired (read-only + export). */
export type BillingStatus = "trialing" | "active" | "past_due" | "canceled" | "expired";

export const GRACE_DAYS = 7;
const DAY = 86_400_000;

/** The plan columns of tenant_settings (packages/db app-schema.ts). */
export interface PlanState {
  /** trial | personal | pro | team | onprem ("paid" = an old row, treated as personal) */
  plan: string;
  planStatus?: string | null;
  trialEndsAt?: Date | null;
  periodStart?: Date | null;
  periodEnd?: Date | null;
  pastDueSince?: Date | null;
  seats?: number | null;
}

export interface Access {
  /** The plan whose limits apply (onprem = none). */
  plan: PlanId | "onprem";
  /** full: everything the plan allows; read_only: read and export only (runs, uploads and edits refused). */
  level: "full" | "read_only";
  status: BillingStatus | "onprem";
  /** Why it is read-only, for the person. */
  reason?: string;
  code?: "trial_ended" | "plan_ended" | "payment_failed";
  /** When access changes next (trial end, period end, grace end). */
  until?: Date | null;
}

export function planOf(v: string): PlanId | "onprem" {
  if (v === "onprem") return "onprem";
  if (v === "paid") return "personal";
  return isPlanId(v) ? v : "trial";
}

export function accessOf(s: PlanState, now = new Date()): Access {
  const plan = planOf(s.plan);
  if (plan === "onprem") return { plan, level: "full", status: "onprem" };
  const t = now.getTime();
  if (plan === "trial") {
    const ended = !!s.trialEndsAt && s.trialEndsAt.getTime() < t;
    return ended
      ? {
          plan,
          level: "read_only",
          status: "expired",
          code: "trial_ended",
          reason:
            "Inferazo Cloud needs a subscription. Choose a plan to use your workspace; until then it is read-only and you can export it any time.",
          until: s.trialEndsAt,
        }
      : { plan, level: "full", status: "trialing", until: s.trialEndsAt ?? null };
  }
  const status = (s.planStatus as BillingStatus | null) ?? "active";
  const ended = (code: Access["code"], reason: string, until?: Date | null): Access => ({
    plan,
    level: "read_only",
    status: status === "expired" ? "expired" : status,
    code,
    reason,
    until: until ?? null,
  });
  if (status === "active" || status === "trialing") return { plan, level: "full", status, until: s.periodEnd ?? null };
  if (status === "past_due") {
    const graceEnd = new Date((s.pastDueSince ?? now).getTime() + GRACE_DAYS * DAY);
    return graceEnd.getTime() > t
      ? { plan, level: "full", status, until: graceEnd }
      : ended(
          "payment_failed",
          "Your last payment did not go through and the 7-day grace period is over. Your workspace is read-only until the payment is fixed.",
          graceEnd,
        );
  }
  if (status === "canceled" && s.periodEnd && s.periodEnd.getTime() > t)
    return { plan, level: "full", status, until: s.periodEnd };
  return ended(
    "plan_ended",
    "Your Inferazo Cloud plan has ended. Your workspace is read-only: export it, or choose a plan to carry on.",
    s.periodEnd,
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Metering

/** The billing month a moment falls in: the subscription's period, or calendar months from the trial's start. */
export function meterPeriod(s: PlanState, now = new Date()): { start: Date; end: Date } {
  if (s.periodStart && s.periodEnd && s.periodStart <= now && now < s.periodEnd)
    return { start: s.periodStart, end: s.periodEnd };
  // No current period (trial, or a lapsed one): the calendar month (UTC).
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return { start, end };
}

/** Minutes of computer time in [from, to): each session counts from its start to its end (or now), clipped. */
export function computerMinutes(
  sessions: { startedAt: Date; finishedAt: Date | null }[],
  from: Date,
  to: Date,
  now = new Date(),
): number {
  let ms = 0;
  for (const s of sessions) {
    const a = Math.max(s.startedAt.getTime(), from.getTime());
    const b = Math.min((s.finishedAt ?? now).getTime(), to.getTime(), now.getTime());
    if (b > a) ms += b - a;
  }
  return Math.round((ms / 60_000) * 100) / 100;
}

export interface Allowance {
  included: number;
  topups: number;
  used: number;
  left: number;
  exhausted: boolean;
}

export function allowance(included: number, topups: number, used: number): Allowance {
  const total = included + topups;
  const left = Math.max(0, total - used);
  return { included, topups, used, left, exhausted: used >= total };
}

/** The in-chat message when a month's AI usage is used up. */
export function aiUsedUpMessage(plan: string, capUsd: number, appUrl: string): string {
  const url = `${appUrl.replace(/\/+$/, "")}/settings/billing`;
  if (planOf(plan) === "trial")
    return `The trial's $${capUsd.toFixed(2)} of AI usage is used up. Choose a plan to carry on: ${url}`;
  return `This month's AI usage ($${capUsd.toFixed(2)} including top-ups) is used up. Add a top-up or upgrade to carry on: ${url}`;
}

/** The message when a month's computer-hours are used up. */
export function hoursUsedUpMessage(plan: string, hours: number, appUrl: string): string {
  const url = `${appUrl.replace(/\/+$/, "")}/settings/billing`;
  if (planOf(plan) === "trial")
    return `The trial's ${hours} computer-hours are used up. Choose a plan to carry on: ${url}`;
  return `This month's ${hours} computer-hours (including top-ups) are used up. Add +20 hours or upgrade to carry on: ${url}`;
}
