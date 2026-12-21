/**
 * Docs: documents people and bots make in the workspace (Ask → Library → Docs).
 *
 * - docs: an in-app document. The body is Markdown (the editor is TipTap, MIT, reading and writing Markdown).
 *   visibility "private": only its author (and owners/admins) see it; "workspace": every member reads it, members edit
 *   it when workspace_can_edit. Only workspace docs feed the workspace knowledge (Ask and bots can cite them); a
 *   private draft is never indexed.
 * - doc_versions: every save keeps the previous text; a version can be restored (which is itself a new version).
 * - doc_comments: a comment on the doc or on a quoted passage; resolve or delete.
 * - doc_suggestions: "edit by asking" and bots' suggested edits: the proposed changes, block by block, waiting for a
 *   person to accept or reject each one. Applied only to the version it was made from.
 * - doc_files: Word, Excel, PowerPoint, PDF and Markdown files made from a spec (bots' docs.create_file, Create with
 *   AI) or exported from a doc. The bytes are in file storage under tenants/<tenant>/doc-files/<id>/file.
 */

import { boolean, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { organization } from "./auth-schema";
import { sealedText } from "./encryption/columns";
import { spaceIdColumn } from "./spaces-schema";

const tenantId = () =>
  text("tenant_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });
const createdAt = () => timestamp("created_at", { withTimezone: true }).defaultNow().notNull();

export const docs = pgTable(
  "docs",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    spaceId: spaceIdColumn(),
    title: text("title").notNull(),
    body: sealedText("body", "docs.body").notNull().default(""),
    version: integer("version").notNull().default(1),
    /** private | workspace */
    visibility: text("visibility").notNull().default("private"),
    /** Workspace docs: members may edit (else only the author and admins). */
    workspaceCanEdit: boolean("workspace_can_edit").notNull().default(true),
    /** A person's user id, or "bot:<bot id>" for a doc a bot made. */
    createdBy: text("created_by").notNull(),
    createdByLabel: text("created_by_label"),
    updatedBy: text("updated_by"),
    updatedByLabel: text("updated_by_label"),
    /** The version last put into the workspace knowledge; null = not indexed. */
    indexedVersion: integer("indexed_version"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] }), index("docs_updated_idx").on(t.tenantId, t.updatedAt)],
);

export const docVersions = pgTable(
  "doc_versions",
  {
    tenantId: tenantId(),
    docId: text("doc_id").notNull(),
    version: integer("version").notNull(),
    title: text("title").notNull(),
    body: sealedText("body", "doc_versions.body").notNull(),
    savedBy: text("saved_by").notNull(),
    savedByLabel: text("saved_by_label"),
    /** saved | restored | suggestion | created */
    note: text("note"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.docId, t.version] }),
    foreignKey({ columns: [t.tenantId, t.docId], foreignColumns: [docs.tenantId, docs.id] }).onDelete("cascade"),
  ],
);

export const docComments = pgTable(
  "doc_comments",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    docId: text("doc_id").notNull(),
    /** The passage the comment is about (empty = the whole doc). */
    quote: text("quote"),
    body: text("body").notNull(),
    authorId: text("author_id").notNull(),
    authorLabel: text("author_label"),
    resolved: boolean("resolved").notNull().default(false),
    resolvedBy: text("resolved_by"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    foreignKey({ columns: [t.tenantId, t.docId], foreignColumns: [docs.tenantId, docs.id] }).onDelete("cascade"),
    index("doc_comments_doc_idx").on(t.tenantId, t.docId),
  ],
);

export interface DocChangeRow {
  id: number;
  at: number;
  before: string[];
  after: string[];
}

export const docSuggestions = pgTable(
  "doc_suggestions",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    docId: text("doc_id").notNull(),
    baseVersion: integer("base_version").notNull(),
    /** What the person asked for, or the bot's note. */
    instruction: text("instruction").notNull(),
    changes: jsonb("changes").$type<DocChangeRow[]>().notNull(),
    /** pending | accepted | rejected | stale */
    status: text("status").notNull().default("pending"),
    createdBy: text("created_by").notNull(),
    createdByLabel: text("created_by_label"),
    decidedBy: text("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    foreignKey({ columns: [t.tenantId, t.docId], foreignColumns: [docs.tenantId, docs.id] }).onDelete("cascade"),
    index("doc_suggestions_doc_idx").on(t.tenantId, t.docId),
  ],
);

export const docFiles = pgTable(
  "doc_files",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    /** The doc it was exported from, if any (kept when the doc is deleted). */
    docId: text("doc_id"),
    title: text("title").notNull(),
    /** docx | xlsx | pptx | pdf | md */
    format: text("format").notNull(),
    filename: text("filename").notNull(),
    storageKey: text("storage_key").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    /** The spec it was made from (no secrets: the same text the file holds). */
    spec: jsonb("spec"),
    /** A person's user id, or "bot:<bot id>". */
    createdBy: text("created_by").notNull(),
    createdByLabel: text("created_by_label"),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] }), index("doc_files_created_idx").on(t.tenantId, t.createdAt)],
);

export const DOCS_TENANT_TABLES = ["docs", "doc_versions", "doc_comments", "doc_suggestions", "doc_files"] as const;
