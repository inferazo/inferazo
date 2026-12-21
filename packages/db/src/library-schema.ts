/**
 * The Library (S.library): items the workspace shared or imported (Inferazo's own catalog is in code), and what each
 * install added so it can be removed again. Same rules as app-schema.ts: tenant_id on every row, RLS from rls.sql.
 */

import { sql } from "drizzle-orm";
import { index, jsonb, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { organization } from "./auth-schema";
import { sealedJson } from "./encryption/columns";

const tenantId = () =>
  text("tenant_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });

export const libraryItems = pgTable(
  "library_items",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    /** bot | skill | routine */
    kind: text("kind").notNull(),
    /** workspace ("Share as template") | community (imported by URL or file by an admin; unverified) */
    source: text("source").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    category: text("category").notNull().default("Shared"),
    /** The template itself (library.ts BotTemplate / TemplateSkill / TemplateRoutine). */
    payload: sealedJson<Record<string, unknown>>("payload", "library_items.payload").notNull(),
    /** pending (only its sharer and admins see it) | approved | rejected */
    status: text("status").notNull().default("pending"),
    originUrl: text("origin_url"),
    submittedBy: text("submitted_by").notNull(),
    reviewedBy: text("reviewed_by"),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    reviewNote: text("review_note"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] }), index("library_items_status_idx").on(t.tenantId, t.status)],
);

export interface LibraryAdded {
  bots: string[];
  skills: string[];
  routines: string[];
}

export const libraryInstalls = pgTable(
  "library_installs",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    /** "inferazo:bot:front-desk", "workspace:<item id>", or "file:<name>" for an imported bot file. */
    itemKey: text("item_key").notNull(),
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    added: jsonb("added").$type<LibraryAdded>().notNull().default(sql`'{"bots":[],"skills":[],"routines":[]}'::jsonb`),
    installedBy: text("installed_by").notNull(),
    installedAt: timestamp("installed_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] })],
);

/** Tables above that hold tenant rows (RLS in rls.sql). */
export const LIBRARY_TENANT_TABLES = ["library_items", "library_installs"] as const;
