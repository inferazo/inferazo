/**
 * Memory across chats (gap list item 1). A memory is a short sentence about a person ("Prefers answers in bullet
 * points") or a bot ("The Smith account's contact is Jane"), kept so new chats don't start from zero.
 *
 * - owner_type "user": one person's memories. Only that person reads, edits or deletes them; never shared.
 * - owner_type "bot": one bot's memories. Admins manage them on the bot's Memory page.
 * - embedding: the memory's vector from our own embedder (packages/models embeddings), kept on the row so a delete
 *   removes the text and its vector together (no copy left in a vector index). Recall reads the owner's rows only
 *   (tenant_id + owner filter) and ranks them in the app; a person keeps at most MEMORY_MAX_ITEMS.
 * - memory_prefs: "Remember things from my chats" (remember, off by default) and "Pause memory" (paused: nothing is
 *   saved or used, nothing is deleted) per person or bot. The workspace switch is tenant_settings.allow_memory.
 */

import { boolean, index, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { organization } from "./auth-schema";
import { sealedJson, sealedText } from "./encryption/columns";
import { spaceIdColumn } from "./spaces-schema";

const tenantId = () =>
  text("tenant_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });

export const memories = pgTable(
  "memories",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    spaceId: spaceIdColumn(),
    /** user | bot */
    ownerType: text("owner_type").notNull(),
    ownerId: text("owner_id").notNull(),
    text: sealedText("text", "memories.text").notNull(),
    /** chat (proposed after a chat) | bot_run (a bot saved it) | manual (typed on the Memory page) */
    sourceType: text("source_type").notNull(),
    /** The chat id or bot run id it came from. */
    sourceId: text("source_id"),
    embedding: sealedJson<number[] | null>("embedding", "memories.embedding"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    index("memories_owner_idx").on(t.tenantId, t.ownerType, t.ownerId),
  ],
);

export const memoryPrefs = pgTable(
  "memory_prefs",
  {
    tenantId: tenantId(),
    ownerType: text("owner_type").notNull(),
    ownerId: text("owner_id").notNull(),
    remember: boolean("remember").notNull().default(false),
    paused: boolean("paused").notNull().default(false),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.ownerType, t.ownerId] })],
);

export const MEMORY_TENANT_TABLES = ["memories", "memory_prefs"] as const;
