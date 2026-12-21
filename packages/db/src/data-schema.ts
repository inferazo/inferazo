/**
 * Ask → Data: databases and uploaded files a workspace asks questions about in plain language.
 *
 * - data_sources: one connection (kind postgres | mysql) or one uploaded file (kind sqlite: an uploaded SQLite
 *   database; kind upload: a CSV or XLSX whose tables were written to a SQLite file). `config` holds what is not
 *   secret (host, port, database, user, ssl mode; or the uploaded file's name and size). The password is in
 *   `secret_enc`, sealed with a key of the workspace's own and bound to this row (packages/data/src/crypto.ts); it is
 *   never sent to a browser. `tables` caches the table and column names for the model's prompt (never rows).
 *   Who may ask: the person who added it, and everyone in the workspace once `workspace` is on.
 * - data_questions: a saved question: its SQL (checked again on every run), the page its result is published to and,
 *   for a routine report, a cron schedule the worker runs it on.
 */

import { sql } from "drizzle-orm";
import { boolean, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { organization } from "./auth-schema";
import { spaceIdColumn } from "./spaces-schema";

const tenantId = () =>
  text("tenant_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });
const ts = (n: string) => timestamp(n, { withTimezone: true });

export interface DataSourceConfig {
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  ssl?: "off" | "require" | "verify";
  filename?: string;
  bytes?: number;
}
export interface DataTable {
  name: string;
  columns: { name: string; type: string }[];
}

export const dataSources = pgTable(
  "data_sources",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    /** The space it belongs to (Spaces); its saved questions follow it (rls.sql space_parent). */
    spaceId: spaceIdColumn(),
    name: text("name").notNull(),
    /** postgres | mysql | sqlite | upload */
    kind: text("kind").notNull(),
    config: jsonb("config").$type<DataSourceConfig>().notNull().default(sql`'{}'::jsonb`),
    secretEnc: text("secret_enc"),
    tables: jsonb("tables").$type<DataTable[]>().notNull().default(sql`'[]'::jsonb`),
    tablesAt: ts("tables_at"),
    createdBy: text("created_by").notNull(),
    /** Everyone in the workspace may ask it questions (otherwise only the person who added it). */
    workspace: boolean("workspace").notNull().default(false),
    createdAt: ts("created_at").defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    index("data_sources_owner_idx").on(t.tenantId, t.createdBy),
    index("data_sources_space_idx").on(t.tenantId, t.spaceId),
  ],
);

export const dataQuestions = pgTable(
  "data_questions",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    sourceId: text("source_id").notNull(),
    createdBy: text("created_by").notNull(),
    title: text("title").notNull(),
    question: text("question").notNull(),
    sql: text("sql").notNull(),
    /** The report page the result is published to (a new version on every run). */
    pageId: text("page_id"),
    /** A routine report: 5-field cron read in `timezone`; null for a question that only runs when asked. */
    cron: text("cron"),
    timezone: text("timezone").notNull().default("UTC"),
    nextRunAt: ts("next_run_at"),
    lastRunAt: ts("last_run_at"),
    lastRows: integer("last_rows"),
    /** Why the last scheduled run failed, in plain words; null after a good run. */
    lastError: text("last_error"),
    createdAt: ts("created_at").defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    foreignKey({ columns: [t.tenantId, t.sourceId], foreignColumns: [dataSources.tenantId, dataSources.id] }).onDelete(
      "cascade",
    ),
    index("data_questions_due_idx").on(t.nextRunAt),
  ],
);

/** Sources before questions: a restore inserts in this order (questions point at their source). */
export const DATA_TENANT_TABLES = ["data_sources", "data_questions"] as const;
