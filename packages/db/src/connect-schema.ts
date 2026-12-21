/**
 * Inferazo Connect (Settings → Permissions → Network): the computers a person connected so their bots' computer
 * browses through that person's own internet connection. Same rules as app-schema.ts: tenant_id on every row,
 * (tenant_id, id) primary keys, RLS from rls.sql. Every query also filters by user_id (a person sees and changes only
 * their own devices; admins may remove anyone's).
 *
 * A device starts "pending" with a one-time pairing code (15 minutes; only its sha256 stored). The client swaps the
 * code for a long random device token (again only the sha256 stored) and the device becomes "active". Removing it
 * sets "revoked", clears the token hash and drops its tunnel at once.
 */
import { index, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { organization } from "./auth-schema";

const ts = (name: string) => timestamp(name, { withTimezone: true });

export const connectDevices = pgTable(
  "connect_devices",
  {
    id: text("id").notNull(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** The person whose bots may use it, and the only person whose traffic it carries. */
    userId: text("user_id").notNull(),
    name: text("name").notNull(),
    /** pending | active | revoked */
    status: text("status").notNull().default("pending"),
    codeHash: text("code_hash"),
    codeExpiresAt: ts("code_expires_at"),
    tokenHash: text("token_hash"),
    /** e.g. darwin-arm64, and the client's version, as it reported them. */
    platform: text("platform"),
    version: text("version"),
    createdAt: ts("created_at").defaultNow().notNull(),
    pairedAt: ts("paired_at"),
    lastSeenAt: ts("last_seen_at"),
    lastIp: text("last_ip"),
    revokedAt: ts("revoked_at"),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] }), index("connect_devices_user_idx").on(t.tenantId, t.userId)],
);

export const CONNECT_TENANT_TABLES = ["connect_devices"] as const;
