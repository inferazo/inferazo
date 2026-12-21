import { createHmac, timingSafeEqual } from "node:crypto";
import { type BillingStatus, CHECKOUT_PLANS, isPaidPlanId, type PaidPlanId, TOPUP_PACKS } from "@inferazo/core";
import {
  type BillingEvent,
  type CheckoutInput,
  type PaymentProvider,
  type TopupInput,
  WebhookSignatureError,
} from "./provider";

/**
 * Kelviq (merchant of record) for Inferazo Cloud. From Kelviq's public docs, checked 18 Dec 2026
 * (https://docs.kelviq.com/api-reference/openapi.json, /guides/webhooks.md, /guides/sandbox.md):
 *
 * - API: https://api.kelviq.com/api/v1 (sandbox https://sandboxapi.kelviq.com/api/v1), `Authorization: Bearer <key>`,
 *   paths end with "/".
 * - Checkout: POST /checkout/ {planIdentifier, chargePeriod MONTHLY|YEARLY|ONE_TIME, successUrl, cancelUrl, customerId,
 *   email, metadata, features [{identifier, quantity}]} -> {checkoutUrl, checkoutSessionId}. No price ids: a Kelviq
 *   plan (identifier) has its monthly and yearly prices; a top-up is a one-time plan.
 * - Portal: POST /portal/session/ {customerId} -> {token, customerPortalUrl}; the link is `<url>?token=<token>`.
 * - Cancel: POST /subscriptions/{id}/cancel/ {cancellationType: CURRENT_PERIOD_ENDS}; undo a scheduled cancel:
 *   DELETE /subscriptions/{id}/scheduled-update/.
 * - Webhooks: headers webhook-id, webhook-timestamp (unix s), webhook-signature "v1,<hex>"; HMAC-SHA256 with the
 *   whole secret string (kq_whsec_...) as key over "<id>.<timestamp>.<raw body>", hex digest (not Standard Webhooks'
 *   base64). We refuse timestamps more than 5 minutes off. Envelope {id, type, created_at, data: {object}}.
 *   Subscription objects carry customer.customer_id (our id = the tenant id), plan.identifier, status, recurrence,
 *   billing_period_start_time / _end_time and end_date (set when a cancel is scheduled). There is no "renewed" or
 *   "expired" event: a renewal is subscription.updated with a new period; the end is subscription.cancelled (also
 *   after 8 failed retries over 14 days). checkout.completed carries our metadata (top-ups).
 */

const env = (k: string) => process.env[k] || undefined;
const TOLERANCE_S = 300;

/** Our plan -> Kelviq plan identifier (env KELVIQ_PLAN_<PLAN>, or KELVIQ_PLAN_TOPUP_<PACK> for a top-up). */
export function kelviqPlanId(plan: string): string | undefined {
  return env(`KELVIQ_PLAN_${plan.toUpperCase()}`);
}

function planFromIdentifier(identifier: unknown): PaidPlanId | null {
  if (typeof identifier !== "string") return null;
  for (const p of CHECKOUT_PLANS) if (kelviqPlanId(p) === identifier) return p;
  return isPaidPlanId(identifier) ? identifier : null;
}

const kelviqStatus: Record<string, BillingStatus> = {
  active: "active",
  trialing: "trialing",
  past_due: "past_due",
  canceled: "canceled",
  cancelled: "canceled",
  paused: "expired",
  unpaid: "expired",
};

const date = (v: unknown): Date | null => {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** Check a Kelviq webhook signature. Pure (tests call it). */
export function verifyKelviqSignature(
  secret: string,
  rawBody: string,
  h: { id: string | null; timestamp: string | null; signature: string | null },
  nowS = Math.floor(Date.now() / 1000),
): void {
  if (!secret) throw new WebhookSignatureError("No webhook secret is set");
  if (!h.id || !h.timestamp || !h.signature) throw new WebhookSignatureError("Missing signature headers");
  const ts = Number(h.timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowS - ts) > TOLERANCE_S) throw new WebhookSignatureError("Too old or future");
  const want = createHmac("sha256", secret).update(`${h.id}.${h.timestamp}.${rawBody}`).digest("hex");
  // The header may hold several space-separated signatures (secret rotation); any one that matches will do.
  const ok = h.signature.split(" ").some((part) => {
    const sig = part.startsWith("v1,") ? part.slice(3) : part;
    const a = Buffer.from(sig, "utf8");
    const b = Buffer.from(want, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  });
  if (!ok) throw new WebhookSignatureError("Bad signature");
}

/** Kelviq's event -> our events. Pure (tests call it). */
export function kelviqEvents(body: Record<string, any>): BillingEvent[] {
  const type = String(body.type ?? "");
  const id = String(body.id ?? "");
  const occurredAt = date(body.created_at) ?? new Date();
  const o = (body.data?.object ?? {}) as Record<string, any>;
  const base = { provider: "kelviq" as const, id, type, occurredAt };
  if (!id) return [];
  if (type.startsWith("subscription.")) {
    const raw = String(o.status ?? "").toLowerCase();
    let status: BillingStatus | undefined = kelviqStatus[raw];
    if (type === "subscription.cancelled") status = "canceled";
    if (type === "subscription.paused") status = "expired";
    if (!status) return [{ ...base, kind: "ignore" }];
    const seatsFeature = env("KELVIQ_SEATS_FEATURE") ?? "seats";
    const seat = Array.isArray(o.features)
      ? (o.features as any[]).find((f) => f?.identifier === seatsFeature || f?.feature?.identifier === seatsFeature)
      : null;
    const seats = Number(seat?.quantity ?? seat?.value ?? 0);
    const end = date(o.end_date);
    return [
      {
        ...base,
        kind: "subscription",
        tenantId: typeof o.customer?.customer_id === "string" ? o.customer.customer_id : null,
        subscriptionId: typeof o.id === "string" ? o.id : null,
        plan: planFromIdentifier(o.plan?.identifier),
        interval: /year/i.test(String(o.recurrence ?? "")) ? "year" : "month",
        status,
        periodStart: date(o.billing_period_start_time),
        periodEnd: status === "canceled" ? (end ?? date(o.billing_period_end_time)) : date(o.billing_period_end_time),
        cancelAtPeriodEnd: status === "active" && !!end,
        ...(seats > 0 ? { seats } : {}),
      },
    ];
  }
  if (type === "invoice.payment_failed" && typeof o.subscription_id === "string")
    return [{ ...base, kind: "subscription", subscriptionId: o.subscription_id, status: "past_due" }];
  if (type === "checkout.completed") {
    const m = (o.metadata ?? {}) as Record<string, unknown>;
    const pack = typeof m.pack === "string" ? m.pack : null;
    if (pack && TOPUP_PACKS.some((p) => p.id === pack) && String(o.status ?? "success") === "success")
      return [
        {
          ...base,
          kind: "topup",
          tenantId:
            typeof m.tenant_id === "string"
              ? m.tenant_id
              : typeof o.customer?.customer_id === "string"
                ? o.customer.customer_id
                : null,
          topup: { packId: pack, ref: `kelviq:${String(o.id ?? id)}` },
        },
      ];
  }
  return [{ ...base, kind: "ignore" }];
}

export class KelviqProvider implements PaymentProvider {
  readonly name = "kelviq" as const;
  constructor(
    private readonly f: typeof fetch = fetch,
    private readonly base = (env("KELVIQ_API_URL") ?? "https://api.kelviq.com/api/v1").replace(/\/+$/, ""),
  ) {}

  private async call(method: string, path: string, body?: unknown): Promise<any> {
    const key = env("KELVIQ_API_KEY");
    if (!key) throw new Error("KELVIQ_API_KEY is not set");
    const r = await this.f(`${this.base}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`Kelviq ${method} ${path} answered ${r.status}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : {};
  }

  async createCheckout(i: CheckoutInput) {
    const planIdentifier = kelviqPlanId(i.plan);
    if (!planIdentifier) throw new Error(`KELVIQ_PLAN_${i.plan.toUpperCase()} is not set`);
    const r = await this.call("POST", "/checkout/", {
      planIdentifier,
      chargePeriod: i.interval === "year" ? "YEARLY" : "MONTHLY",
      customerId: i.tenantId,
      email: i.email,
      successUrl: i.successUrl,
      cancelUrl: i.cancelUrl,
      metadata: { tenant_id: i.tenantId, plan: i.plan, interval: i.interval },
      ...(i.plan === "team"
        ? { features: [{ identifier: env("KELVIQ_SEATS_FEATURE") ?? "seats", quantity: i.seats }] }
        : {}),
    });
    return { url: String(r.checkoutUrl), id: String(r.checkoutSessionId) };
  }

  async createTopupCheckout(i: TopupInput) {
    const planIdentifier = kelviqPlanId(`topup_${i.packId}`);
    if (!planIdentifier) throw new Error(`KELVIQ_PLAN_TOPUP_${i.packId.toUpperCase()} is not set`);
    const r = await this.call("POST", "/checkout/", {
      planIdentifier,
      chargePeriod: "ONE_TIME",
      customerId: i.tenantId,
      email: i.email,
      successUrl: i.successUrl,
      cancelUrl: i.cancelUrl,
      metadata: { tenant_id: i.tenantId, pack: i.packId },
    });
    return { url: String(r.checkoutUrl), id: String(r.checkoutSessionId) };
  }

  async portalUrl(tenantId: string) {
    const r = await this.call("POST", "/portal/session/", { customerId: tenantId });
    return `${r.customerPortalUrl}?token=${encodeURIComponent(String(r.token))}`;
  }

  async cancelAtPeriodEnd(subscriptionId: string) {
    await this.call("POST", `/subscriptions/${encodeURIComponent(subscriptionId)}/cancel/`, {
      cancellationType: "CURRENT_PERIOD_ENDS",
    });
  }

  async resume(subscriptionId: string) {
    await this.call("DELETE", `/subscriptions/${encodeURIComponent(subscriptionId)}/scheduled-update/`);
  }

  parseWebhook(rawBody: string, headers: Headers): BillingEvent[] {
    verifyKelviqSignature(env("KELVIQ_WEBHOOK_SECRET") ?? "", rawBody, {
      id: headers.get("webhook-id"),
      timestamp: headers.get("webhook-timestamp"),
      signature: headers.get("webhook-signature"),
    });
    let body: Record<string, any>;
    try {
      body = JSON.parse(rawBody);
    } catch {
      throw new WebhookSignatureError("Not JSON");
    }
    return kelviqEvents(body);
  }
}
