/**
 * Inferazo Cloud billing (hosted service only; docs/cloud-plans.md). The plan state the app checks on every request
 * is on tenant_settings (plan, plan_status, period_*, past_due_since, seats): one row, read with the settings the
 * request already loads. These tables keep the payment provider's side and the metering extras:
 *
 * - billing_subscriptions (tenant): the provider's customer and subscription ids for the workspace, and the time of
 *   the newest event applied (older events arriving late are ignored for state, still recorded as received).
 * - billing_topups (tenant): prepaid packs (+computer-hours, +AI usage) for one billing month.
 * - billing_events (not a tenant table): every webhook event received, keyed by (provider, event_id), so a replay is
 *   answered 200 and applied once. A signed event that names no workspace yet still has a row.
 */
import { boolean, index, integer, numeric, pgTable, primaryKey, text, timestamp, unique } from "drizzle-orm/pg-core";
import { organization } from "./auth-schema";

const ts = (name: string) => timestamp(name, { withTimezone: true });
const tenantId = () =>
  text("tenant_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });

export const billingSubscriptions = pgTable("billing_subscriptions", {
  tenantId: tenantId().primaryKey(),
  /** kelviq | fake */
  provider: text("provider").notNull(),
  /** Our id for the customer at the provider (Kelviq customerId = the tenant id). */
  customerId: text("customer_id").notNull(),
  subscriptionId: text("subscription_id"),
  plan: text("plan").notNull(),
  /** month | year */
  interval: text("interval").notNull().default("month"),
  status: text("status").notNull(),
  currentPeriodStart: ts("current_period_start"),
  currentPeriodEnd: ts("current_period_end"),
  cancelAtPeriodEnd: boolean("cancel_at_period_end").notNull().default(false),
  seats: integer("seats").notNull().default(1),
  /** The provider's time of the newest event applied. */
  lastEventAt: ts("last_event_at"),
  createdAt: ts("created_at").defaultNow().notNull(),
  updatedAt: ts("updated_at").defaultNow().notNull(),
});

export const billingTopups = pgTable(
  "billing_topups",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    /** computer_hours | ai_usd */
    kind: text("kind").notNull(),
    amount: numeric("amount", { precision: 12, scale: 4, mode: "number" }).notNull(),
    priceUsd: numeric("price_usd", { precision: 12, scale: 2, mode: "number" }).notNull(),
    /** The billing month it counts in. */
    periodStart: ts("period_start").notNull(),
    periodEnd: ts("period_end").notNull(),
    /** The provider's checkout or order id: one top-up per payment. */
    providerRef: text("provider_ref").notNull(),
    createdAt: ts("created_at").defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    unique("billing_topups_ref").on(t.providerRef),
    index("billing_topups_period").on(t.tenantId, t.periodStart),
  ],
);

export const billingEvents = pgTable(
  "billing_events",
  {
    provider: text("provider").notNull(),
    eventId: text("event_id").notNull(),
    type: text("type").notNull(),
    tenantId: text("tenant_id"),
    /** The provider's time of the event. */
    occurredAt: ts("occurred_at"),
    receivedAt: ts("received_at").defaultNow().notNull(),
    /** applied | ignored_old | ignored_unknown | no_tenant | error: <message> */
    result: text("result"),
  },
  (t) => [primaryKey({ columns: [t.provider, t.eventId] })],
);

export const BILLING_TENANT_TABLES = ["billing_subscriptions", "billing_topups"] as const;
