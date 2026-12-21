import { createHmac, timingSafeEqual } from "node:crypto";
import { type BillingStatus, type Interval, isPaidPlanId, loadConfig, TOPUP_PACKS } from "@inferazo/core";
import {
  type BillingEvent,
  type CheckoutInput,
  type PaymentProvider,
  type TopupInput,
  WebhookSignatureError,
} from "./provider";

/**
 * A stand-in payment provider for tests and development (BILLING_PROVIDER=fake; refused unless FAKE_BILLING_SECRET is
 * set). Checkout links point at this server's /api/billing/fake/checkout, which "pays" at once and applies the same
 * events a real provider's webhook would. Its webhook (/api/billing/webhook/fake) takes a JSON array of events signed
 * with HMAC-SHA256(FAKE_BILLING_SECRET) in x-fake-signature, so tests can send renewals, failures, cancels, replays
 * and out-of-order deliveries.
 */
const secret = () => process.env.FAKE_BILLING_SECRET ?? "";
const appUrl = () => loadConfig().appUrl.replace(/\/+$/, "");
const DAY = 86_400_000;

export const fakeSign = (body: string, key = secret()) => createHmac("sha256", key).update(body).digest("hex");

function signToken(v: Record<string, unknown>): string {
  const body = Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${body}.${fakeSign(`token.${body}`)}`;
}

export function readFakeToken(t: string): Record<string, unknown> {
  const [body, sig] = t.split(".");
  if (!body || !sig || !secret()) throw new WebhookSignatureError("Bad token");
  const want = Buffer.from(fakeSign(`token.${body}`));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) throw new WebhookSignatureError("Bad token");
  const v = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  if (typeof v.exp !== "number" || v.exp < Date.now()) throw new WebhookSignatureError("Expired");
  return v;
}

/** The events a fake checkout produces when "paid". */
export function fakeCheckoutEvents(t: Record<string, unknown>, now = new Date()): BillingEvent[] {
  const id = `fake_${t.kind}_${t.n}`;
  if (t.kind === "topup")
    return [
      {
        provider: "fake",
        id,
        kind: "topup",
        type: "checkout.completed",
        occurredAt: now,
        tenantId: String(t.tenantId),
        topup: { packId: String(t.packId), ref: `fake:${t.n}` },
      },
    ];
  const interval: Interval = t.interval === "year" ? "year" : "month";
  return [
    {
      provider: "fake",
      id,
      kind: "subscription",
      type: "subscription.created",
      occurredAt: now,
      tenantId: String(t.tenantId),
      subscriptionId: `fake_sub_${t.tenantId}`,
      plan: isPaidPlanId(t.plan) ? t.plan : "personal",
      interval,
      status: "active",
      periodStart: now,
      periodEnd: new Date(now.getTime() + (interval === "year" ? 365 : 30) * DAY),
      cancelAtPeriodEnd: false,
      seats: Number(t.seats ?? 1),
    },
  ];
}

const date = (v: unknown) => (v === null || v === undefined ? (v as null | undefined) : new Date(String(v)));

export class FakeProvider implements PaymentProvider {
  readonly name = "fake" as const;

  private link(v: Record<string, unknown>) {
    if (!secret()) throw new Error("FAKE_BILLING_SECRET is not set");
    const token = signToken({ ...v, n: crypto.randomUUID(), exp: Date.now() + 3_600_000 });
    return { url: `${appUrl()}/api/billing/fake/checkout?t=${token}`, id: `fake_cs_${token.slice(-12)}` };
  }

  async createCheckout(i: CheckoutInput) {
    return this.link({ kind: "subscription", ...i });
  }

  async createTopupCheckout(i: TopupInput) {
    if (!TOPUP_PACKS.some((p) => p.id === i.packId)) throw new Error("Unknown pack");
    return this.link({ kind: "topup", ...i });
  }

  async portalUrl() {
    return `${appUrl()}/settings/billing?portal=fake`;
  }

  async cancelAtPeriodEnd() {}

  async resume() {}

  parseWebhook(rawBody: string, headers: Headers): BillingEvent[] {
    const sig = headers.get("x-fake-signature") ?? "";
    if (!secret()) throw new WebhookSignatureError("FAKE_BILLING_SECRET is not set");
    const want = Buffer.from(fakeSign(rawBody));
    const got = Buffer.from(sig);
    if (want.length !== got.length || !timingSafeEqual(want, got)) throw new WebhookSignatureError("Bad signature");
    const list = JSON.parse(rawBody) as Record<string, unknown>[];
    if (!Array.isArray(list)) throw new WebhookSignatureError("Not a list");
    return list.map((e) => ({
      provider: "fake" as const,
      id: String(e.id),
      kind: (e.kind as BillingEvent["kind"]) ?? "subscription",
      type: String(e.type ?? e.kind ?? "event"),
      occurredAt: new Date(String(e.occurredAt ?? new Date().toISOString())),
      tenantId: (e.tenantId as string | null | undefined) ?? null,
      subscriptionId: (e.subscriptionId as string | null | undefined) ?? null,
      plan: isPaidPlanId(e.plan) ? e.plan : null,
      ...(e.interval ? { interval: e.interval as Interval } : {}),
      ...(e.status ? { status: e.status as BillingStatus } : {}),
      ...(e.periodStart !== undefined ? { periodStart: date(e.periodStart) } : {}),
      ...(e.periodEnd !== undefined ? { periodEnd: date(e.periodEnd) } : {}),
      ...(e.cancelAtPeriodEnd !== undefined ? { cancelAtPeriodEnd: !!e.cancelAtPeriodEnd } : {}),
      ...(e.seats ? { seats: Number(e.seats) } : {}),
      ...(e.topup ? { topup: e.topup as { packId: string; ref: string } } : {}),
    }));
  }
}
