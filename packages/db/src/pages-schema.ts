/**
 * Pages (gap list item 9 + the owner's "Pages like Grok Bot"): saved, versioned pages people read or use.
 *
 * - kind "report": a chat answer, a Deep research report or a bot's output, published as a read-only page (markdown,
 *   shown with a print layout; tables also drawn as charts).
 * - kind "app": a page the model built on request (a dashboard, calculator, checklist, report layout): one
 *   self-contained HTML document, shown only inside a sandboxed iframe from /p/ with a strict CSP (no network, no
 *   same-origin, no top navigation, no form posts). Optional `data`: a JSON snapshot attached when it was built; a page
 *   never reaches workspace data live.
 * - kind "live": a page of live blocks (live-blocks.ts): a JSON block list, drawn by the app itself (no page
 *   JavaScript), whose tables, charts, buttons and forms run when someone opens or presses them, with that person's
 *   own permissions (or the owner's, for a block the owner allowed on links). page_block_uses counts runs for the
 *   rate limits.
 * - Every change is a new row in page_versions; restoring an old version copies it as the newest.
 * - Who sees it: its creator; everyone in the workspace when shared there; anyone holding an unguessable link
 *   (page_links: token hash only, optional expiry and password, revocable, view count). A bot's pages (bot_id) are
 *   listed under the bot for admins.
 */

import { boolean, foreignKey, index, integer, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { organization } from "./auth-schema";
import { sealedJson, sealedText } from "./encryption/columns";
import { spaceIdColumn } from "./spaces-schema";

const tenantId = () =>
  text("tenant_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });
const ts = (n: string) => timestamp(n, { withTimezone: true });

export const pages = pgTable(
  "pages",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    spaceId: spaceIdColumn(),
    /** report | app */
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    createdBy: text("created_by").notNull(),
    /** A bot's page (made by a routine or a bot run); null for a person's. */
    botId: text("bot_id"),
    /** chat_message | bot_run | routine | built */
    sourceType: text("source_type").notNull(),
    sourceId: text("source_id"),
    /** Shared with everyone in the workspace (otherwise only its creator, admins for a bot's page, and links). */
    workspace: boolean("workspace").notNull().default(false),
    currentVersion: integer("current_version").notNull().default(1),
    views: integer("views").notNull().default(0),
    createdAt: ts("created_at").defaultNow().notNull(),
    updatedAt: ts("updated_at").defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] }), index("pages_owner_idx").on(t.tenantId, t.createdBy)],
);

export const pageVersions = pgTable(
  "page_versions",
  {
    tenantId: tenantId(),
    pageId: text("page_id").notNull(),
    version: integer("version").notNull(),
    /** Markdown (report) or a whole HTML document (app). */
    content: sealedText("content", "page_versions.content").notNull(),
    /** App pages: the JSON snapshot the page reads (window.PAGE_DATA). */
    data: sealedJson<unknown>("data", "page_versions.data"),
    /** What was asked for this version ("Add a total row"), or "Restored version 2". */
    note: text("note"),
    createdBy: text("created_by").notNull(),
    createdAt: ts("created_at").defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.pageId, t.version] }),
    foreignKey({ columns: [t.tenantId, t.pageId], foreignColumns: [pages.tenantId, pages.id] }).onDelete("cascade"),
  ],
);

export const pageLinks = pgTable(
  "page_links",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    pageId: text("page_id").notNull(),
    /** sha256 of the link's secret token; the token itself is shown once. */
    tokenHash: text("token_hash").notNull(),
    /** scrypt hash ("salt:hash", hex) of an optional password. */
    passwordHash: text("password_hash"),
    expiresAt: ts("expires_at"),
    revokedAt: ts("revoked_at"),
    views: integer("views").notNull().default(0),
    createdBy: text("created_by").notNull(),
    createdAt: ts("created_at").defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    foreignKey({ columns: [t.tenantId, t.pageId], foreignColumns: [pages.tenantId, pages.id] }).onDelete("cascade"),
    index("page_links_token_idx").on(t.tokenHash),
  ],
);

/**
 * One run of a live block (a refresh, a button press, a form sent), kept for the rate limits: per person (or per link
 * and visitor) and per page. Old rows are pruned as new ones are written (live-pages.ts).
 */
export const pageBlockUses = pgTable(
  "page_block_uses",
  {
    tenantId: tenantId(),
    id: text("id").notNull(),
    pageId: text("page_id").notNull(),
    blockId: text("block_id").notNull(),
    /** user:<id> | link:<link id>:<visitor hash> */
    who: text("who").notNull(),
    /** read | act */
    kind: text("kind").notNull(),
    createdAt: ts("created_at").defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    foreignKey({ columns: [t.tenantId, t.pageId], foreignColumns: [pages.tenantId, pages.id] }).onDelete("cascade"),
    index("page_block_uses_who_idx").on(t.tenantId, t.who, t.createdAt),
  ],
);

export const PAGES_TENANT_TABLES = ["pages", "page_versions", "page_links", "page_block_uses"] as const;
