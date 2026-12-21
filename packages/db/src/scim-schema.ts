/**
 * Automatic user setup (SCIM 2.0, RFC 7643/7644) per workspace. Same rules as app-schema.ts: tenant_id on every row,
 * (tenant_id, id) primary keys, RLS from rls.sql.
 */
import { sql } from "drizzle-orm";
import { boolean, index, jsonb, pgTable, primaryKey, text, timestamp, unique } from "drizzle-orm/pg-core";
import { organization } from "./auth-schema";

const tenantId = () =>
  text("tenant_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });
const createdAt = () => timestamp("created_at", { withTimezone: true }).defaultNow().notNull();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).defaultNow().notNull();

/**
 * The workspace's SCIM bearer token (Settings → Automatic user setup). The token names its tenant
 * (izscim.<tenant>.<secret>), so a lookup never searches across tenants; only its sha256 is stored; it is shown once.
 */
export const scimTokens = pgTable(
  "scim_tokens",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    tokenHash: text("token_hash").notNull(),
    tokenHint: text("token_hint").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] })],
);

/** A person as the identity provider sees them, linked to an Inferazo user. active=false: deactivated. */
export const scimUsers = pgTable(
  "scim_users",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    userId: text("user_id").notNull(),
    userName: text("user_name").notNull(),
    externalId: text("external_id"),
    active: boolean("active").notNull().default(true),
    displayName: text("display_name"),
    givenName: text("given_name"),
    familyName: text("family_name"),
    emails: jsonb("emails")
      .$type<{ value: string; type?: string; primary?: boolean }[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** The role this person had when deactivated, restored on reactivation. */
    suspendedRole: text("suspended_role"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    unique("scim_users_user").on(t.tenantId, t.userId),
    index("scim_users_name_idx").on(t.tenantId, sql`lower(${t.userName})`),
  ],
);

export const scimGroups = pgTable(
  "scim_groups",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    displayName: text("display_name").notNull(),
    externalId: text("external_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] })],
);

export const scimGroupMembers = pgTable(
  "scim_group_members",
  {
    tenantId: tenantId(),
    groupId: text("group_id").notNull(),
    scimUserId: text("scim_user_id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.groupId, t.scimUserId] })],
);

export const SCIM_TENANT_TABLES = ["scim_tokens", "scim_users", "scim_groups", "scim_group_members"] as const;
