/**
 * Platform features: public API keys (and, later, phone push subscriptions and meeting-bot sessions).
 * Same rules as app-schema.ts: tenant_id on every row, (tenant_id, id) primary keys, RLS from rls.sql.
 */

import { bigint, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique } from "drizzle-orm/pg-core";
import { organization } from "./auth-schema";
import { sealedJson } from "./encryption/columns";

const tenantId = () =>
  text("tenant_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });
const createdAt = () => timestamp("created_at", { withTimezone: true }).defaultNow().notNull();

/**
 * A workspace API key (Settings → API keys). Only the sha256 of the key is stored; the key is shown once.
 * The key names its tenant (izapi.<tenant>.<secret>) so a lookup never searches across tenants.
 * scopes: chat, documents, bots, activity:read. Requests act as the admin who made the key and stop working
 * when that person leaves the workspace or the key is revoked.
 */
export const apiKeys = pgTable(
  "api_keys",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull(),
    tokenHint: text("token_hint").notNull(),
    scopes: text("scopes").array().notNull(),
    ratePerMinute: integer("rate_per_minute").notNull().default(60),
    /** The space the key works in (spaces-schema.ts): the maker's current space; null on older keys = General. */
    spaceId: text("space_id"),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    unique("api_keys_token_unique").on(t.tokenHash),
    index("api_keys_tenant_idx").on(t.tenantId),
  ],
);

/**
 * A person's phone or browser that gets Web Push notifications (opt-in, Approvals page). Pushes carry no content,
 * only "1 approval waiting" or "You were mentioned"; notifiedAt marks what this device was last told about.
 */
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    userId: text("user_id").notNull(),
    endpoint: text("endpoint").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    userAgent: text("user_agent"),
    createdAt: createdAt(),
    notifiedAt: timestamp("notified_at", { withTimezone: true }).defaultNow().notNull(),
    failures: integer("failures").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    unique("push_subscriptions_endpoint_unique").on(t.tenantId, t.endpoint),
    index("push_subscriptions_user_idx").on(t.tenantId, t.userId),
  ],
);

/**
 * Install-wide secrets that belong to no workspace (the Web Push VAPID key pair), encrypted with APP_SECRET.
 * Not a tenant table: no workspace data, and every web process of the install reads the same row.
 */
export const installSecrets = pgTable("install_secrets", {
  name: text("name").primaryKey(),
  valueEnc: text("value_enc").notNull(),
  createdAt: createdAt(),
});

/**
 * One meeting the meeting bot joins (Ask → Scribe → Meetings): a link a person pasted, or a calendar event marked
 * "Inferazo notes". status: queued | joining | waiting | recording | transcribing | done | failed | cancelled.
 */
export const meetingSessions = pgTable(
  "meeting_sessions",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    createdBy: text("created_by").notNull(),
    url: text("url").notNull(),
    platform: text("platform").notNull(),
    title: text("title").notNull(),
    source: text("source").notNull().default("link"),
    eventId: text("event_id"),
    startsAt: timestamp("starts_at", { withTimezone: true }),
    status: text("status").notNull().default("queued"),
    participants: jsonb("participants").$type<string[]>().notNull().default([]),
    scribeNoteId: text("scribe_note_id"),
    error: text("error"),
    joinedAt: timestamp("joined_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    unique("meeting_sessions_event_unique").on(t.tenantId, t.eventId),
    index("meeting_sessions_status_idx").on(t.tenantId, t.status),
  ],
);

/**
 * Scribe "Record now" streaming in (docs/meetings.md): the browser sends the recording in numbered pieces while it
 * records (tenants/<id>/scribe-live/<session>/<n>); a dropped connection resends what is missing. Finishing joins the
 * pieces into a normal scribe note's audio. live_text: the rough live transcript, by segment number; live_off: why
 * the live transcript stopped (the speech service slower than real time), else null.
 */
export const scribeLiveSessions = pgTable(
  "scribe_live_sessions",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    createdBy: text("created_by").notNull(),
    title: text("title").notNull(),
    template: text("template").notNull(),
    mime: text("mime").notNull(),
    /** Piece numbers received so far (0-based). */
    chunksDone: jsonb("chunks_done").$type<number[]>().notNull().default([]),
    bytes: bigint("bytes", { mode: "number" }).notNull().default(0),
    /** open | finished | discarded */
    status: text("status").notNull().default("open"),
    liveText: sealedJson<Record<string, string>>("live_text", "scribe_live_sessions.live_text").notNull().default({}),
    liveOff: text("live_off"),
    noteId: text("note_id"),
    consentAt: timestamp("consent_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] }), index("scribe_live_user_idx").on(t.tenantId, t.createdBy)],
);

export const PLATFORM_TENANT_TABLES = [
  "api_keys",
  "push_subscriptions",
  "meeting_sessions",
  "scribe_live_sessions",
] as const;
