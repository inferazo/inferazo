/**
 * Remote access (Settings → Remote access, on-prem): the phones and laptops an admin added, and the sessions that
 * were signed in from outside the office. Same rules as app-schema.ts: tenant_id on every row, (tenant_id, id)
 * primary keys, RLS from rls.sql.
 */
import { index, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { organization } from "./auth-schema";

const tenantId = () =>
  text("tenant_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });
const ts = (name: string) => timestamp(name, { withTimezone: true });

/**
 * A device an admin added. It starts as an invite (a one-time code in a link or QR code, only its sha256 stored);
 * opening the link on the device swaps the code for a long random device token kept in an httpOnly cookie (again only
 * the sha256 is stored). The first person to sign in on it becomes its owner (or the invited email, when one was given).
 */
export const remoteDevices = pgTable(
  "remote_devices",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    name: text("name").notNull(),
    /** Only this person may use the device (null: whoever signs in on it first). */
    email: text("email"),
    userId: text("user_id"),
    /** invited | active | revoked */
    status: text("status").notNull().default("invited"),
    inviteHash: text("invite_hash"),
    inviteExpiresAt: ts("invite_expires_at"),
    tokenHash: text("token_hash"),
    userAgent: text("user_agent"),
    createdBy: text("created_by").notNull(),
    createdAt: ts("created_at").defaultNow().notNull(),
    joinedAt: ts("joined_at"),
    lastSeenAt: ts("last_seen_at"),
    lastIp: text("last_ip"),
    revokedAt: ts("revoked_at"),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    index("remote_devices_token_idx").on(t.tenantId, t.tokenHash),
    index("remote_devices_invite_idx").on(t.tenantId, t.inviteHash),
  ],
);

/**
 * One row per session that was signed in through the remote entry. expires_at is the hard end of the session
 * (shorter than an office session); the row goes when the session does.
 */
export const remoteSessions = pgTable(
  "remote_sessions",
  {
    sessionId: text("session_id").notNull(),
    tenantId: tenantId(),
    userId: text("user_id").notNull(),
    deviceId: text("device_id"),
    ip: text("ip"),
    createdAt: ts("created_at").defaultNow().notNull(),
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.sessionId] }),
    index("remote_sessions_user_idx").on(t.tenantId, t.userId),
  ],
);

export const REMOTE_TENANT_TABLES = ["remote_devices", "remote_sessions"] as const;
