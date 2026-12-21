/**
 * Spaces: separate areas inside one workspace ("General", "Finance team", "Private"). Bots, rooms, Ask chats,
 * documents, memory, routines, pages, docs and computers each belong to one space (their space_id column). People see a
 * space's things only while they work in it and only when they are its members (space_members). Nothing crosses spaces
 * unless someone shares one item into another space (space_shares; read-only there).
 *
 * Enforced by Postgres, not only the UI: every space-owned table has restrictive RLS policies (rls.sql) on top of the
 * tenant one, keyed on two per-transaction settings that withTenant() sets from the request's space scope (spaces.ts):
 *   app.space_ids  the spaces this transaction may read and write (the person's current space). Empty = a system
 *                  task (the worker's schedulers, backups) that is not limited to a space.
 *   app.space_id   the space new rows go into (the space_id column default).
 * A row inserted with no space (a system task) is put in the row's natural space by a trigger (a run in its room's or
 * bot's space) or else the workspace's General space (functions.sql: fill_space_id()).
 */
import { sql } from "drizzle-orm";
import { index, pgTable, primaryKey, text, timestamp, unique, uniqueIndex } from "drizzle-orm/pg-core";
import { organization } from "./auth-schema";

const tenantId = () =>
  text("tenant_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });

/** The space_id column of a space-owned table: the transaction's current space unless given (trigger fills the rest). */
export const spaceIdColumn = () =>
  text("space_id").notNull().default(sql`nullif(current_setting('app.space_id', true), '')`);

export const spaces = pgTable(
  "spaces",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    name: text("name").notNull(),
    /** general (every workspace has exactly one; new members join it) | team | private (made by one person for themselves) */
    kind: text("kind").notNull().default("team"),
    description: text("description"),
    /** A colour for the switcher dot. */
    color: text("color"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    unique("spaces_id_unique").on(t.id),
    // Team space names are unique in a workspace; everyone may call their own space "Private".
    uniqueIndex("spaces_name_unique").on(t.tenantId, t.name).where(sql`kind <> 'private'`),
  ],
);

export const spaceMembers = pgTable(
  "space_members",
  {
    tenantId: tenantId(),
    spaceId: text("space_id").notNull(),
    userId: text("user_id").notNull(),
    /** manager (adds and removes members, renames) | member */
    role: text("role").notNull().default("member"),
    addedBy: text("added_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.spaceId, t.userId] }), index("space_members_user_idx").on(t.userId)],
);

/** One item shared from its own space into another space, where its members can see it (not change it). */
export const spaceShares = pgTable(
  "space_shares",
  {
    tenantId: tenantId(),
    /** The space the item is shared into. */
    spaceId: text("space_id").notNull(),
    /** bot | document | doc | page | routine | computer */
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id").notNull(),
    /** The item's own space, for the list on the Spaces page. */
    fromSpaceId: text("from_space_id").notNull(),
    sharedBy: text("shared_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.spaceId, t.resourceType, t.resourceId] }),
    index("space_shares_resource_idx").on(t.tenantId, t.resourceType, t.resourceId),
  ],
);

export const SPACE_TENANT_TABLES = ["spaces", "space_members", "space_shares"] as const;

/** Tables whose rows belong to a space (space_id column, restrictive space policies in rls.sql). */
export const SPACE_OWNED_TABLES = [
  "bots",
  "bot_runs",
  "rooms",
  "chats",
  "documents",
  "memories",
  "routines",
  "pages",
  "docs",
  "computers",
  "tasks",
  "contacts",
  "contact_imports",
  "vault_items",
  "data_sources",
] as const;

/** The resource_type of a space share for each shareable table. */
export const SHARE_TYPES = {
  bots: "bot",
  documents: "document",
  docs: "doc",
  pages: "page",
  routines: "routine",
  computers: "computer",
} as const;
