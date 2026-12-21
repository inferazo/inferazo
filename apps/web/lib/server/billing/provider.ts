import type { BillingStatus, Interval, PaidPlanId } from "@inferazo/core";

/**
 * A payment provider for Inferazo Cloud (hosted service only). Kelviq in production (kelviq.ts), a fake for tests and
 * development (fake.ts). The provider is the merchant of record; we keep no card data. Everything the app needs from
 * a provider's webhooks is turned into BillingEvent first, so the state machine (state.ts) is provider-free.
 */
export interface CheckoutInput {
  tenantId: string;
  email: string;
  plan: PaidPlanId;
  interval: Interval;
  seats: number;
  successUrl: string;
  cancelUrl: string;
}

export interface TopupInput {
  tenantId: string;
  email: string;
  packId: string;
  successUrl: string;
  cancelUrl: string;
}

export interface PaymentProvider {
  readonly name: "kelviq" | "fake";
  /** A hosted checkout page for a subscription. Our customer id at the provider is the tenant id. */
  createCheckout(i: CheckoutInput): Promise<{ url: string; id: string }>;
  /** A hosted checkout for a one-time top-up pack. */
  createTopupCheckout(i: TopupInput): Promise<{ url: string; id: string }>;
  /** The provider's customer portal (payment method, invoices, receipts), signed in for this customer. */
  portalUrl(tenantId: string): Promise<string>;
  /** Cancel a subscription at the end of the period paid for. */
  cancelAtPeriodEnd(subscriptionId: string): Promise<void>;
  /** Undo a cancel that has not happened yet. */
  resume(subscriptionId: string): Promise<void>;
  /**
   * Check the signature on a webhook (raw body as received) and turn it into events. Throws WebhookSignatureError when
   * the signature is missing, wrong or too old.
   */
  parseWebhook(rawBody: string, headers: Headers): BillingEvent[];
}

export class WebhookSignatureError extends Error {}

export interface BillingEvent {
  provider: "kelviq" | "fake";
  /** The provider's event id (replays carry the same one). */
  id: string;
  /** subscription: a subscription's new state; topup: a paid top-up; ignore: nothing to do (recorded only). */
  kind: "subscription" | "topup" | "ignore";
  /** The provider's raw event type, for the log. */
  type: string;
  occurredAt: Date;
  /** The workspace, when the event names it (our customer id); else found from the subscription id. */
  tenantId?: string | null;
  subscriptionId?: string | null;
  plan?: PaidPlanId | null;
  interval?: Interval;
  status?: BillingStatus;
  periodStart?: Date | null;
  periodEnd?: Date | null;
  cancelAtPeriodEnd?: boolean;
  seats?: number;
  topup?: { packId: string; ref: string };
}
