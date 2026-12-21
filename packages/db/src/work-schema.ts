/**
 * Work views: the task board (Tasks page, bots' tasks.* tools) and the contacts list (Contacts page, bots'
 * contacts.* tools).
 *
 * - tasks: one card on the workspace's board. Every member sees and moves every card (a team board, like rooms'
 *   #general); the owner is a person (a member's user id) or a bot. A card given to a bot is worked by a run with the
 *   card as the instruction (run_id is the newest such run); the bot moves the card itself with tasks.update, and a
 *   run that ends without doing so moves it (packages/bots/src/tasks.ts, settleTaskRuns).
 *   links: in-app places (a chat, a run, a page, a room) or web addresses this card is about.
 *   contact_email ties a card to a contact's timeline (Contacts page) by address, with no foreign key.
 * - contacts: people and companies the office deals with. One row per email address in a space (the unique
 *   index is the dedupe: an import or a bot never makes a second row for an address; it fills the first one's empty
 *   fields). A contact with no address is allowed (a company, a phone-only person). No marketing fields: there is
 *   no consent state, list or campaign here, and nothing sends to contacts.
 * - contact_imports: rows read from a CSV file or from a connected mailbox's senders, waiting for an admin. Nothing
 *   becomes a contact until an admin approves the import; a rejected one keeps only its counts.
 *
 * Spaces (spaces-schema.ts): every row belongs to one space, the one it was made in (General for rows from before
 * spaces). Row-level security shows a person the rows of their spaces only, so each space has its own board and its
 * own contacts, and an address is unique within a space.
 */
import { index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { organization } from "./auth-schema";
import { spaceIdColumn } from "./spaces-schema";

const tenantId = () =>
  text("tenant_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });
const createdAt = () => timestamp("created_at", { withTimezone: true }).defaultNow().notNull();

export interface TaskLink {
  /** chat | run | page | room | doc | web */
  kind: string;
  /** An in-app path ("/pages/abc") or an http(s) address. */
  href: string;
  label: string;
}

export const tasks = pgTable(
  "tasks",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    spaceId: spaceIdColumn(),
    title: text("title").notNull(),
    notes: text("notes").notNull().default(""),
    /** todo | doing | waiting | done ("waiting" = waiting on a person). */
    status: text("status").notNull().default("todo"),
    /** Order inside its column, smallest first. */
    position: integer("position").notNull().default(0),
    /** person | bot | null (nobody yet). */
    ownerType: text("owner_type"),
    /** A member's user id, or a bot id. */
    ownerId: text("owner_id"),
    ownerLabel: text("owner_label"),
    /** A calendar day, "2026-12-31" (no time of day, no zone). */
    dueOn: text("due_on"),
    links: jsonb("links").$type<TaskLink[]>().notNull().default([]),
    contactEmail: text("contact_email"),
    /** The newest run a bot started for this card. */
    runId: text("run_id"),
    /** The run status the card last followed; "moved" = a bot or a person put the card somewhere; "final" = over. */
    runSeen: text("run_seen"),
    /** A person's user id, or "bot:<bot id>". */
    createdBy: text("created_by").notNull(),
    createdByLabel: text("created_by_label"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    doneAt: timestamp("done_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    index("tasks_board_idx").on(t.tenantId, t.status, t.position),
    index("tasks_owner_idx").on(t.tenantId, t.ownerType, t.ownerId),
    index("tasks_space_idx").on(t.tenantId, t.spaceId),
  ],
);

export const contacts = pgTable(
  "contacts",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    spaceId: spaceIdColumn(),
    /** person | company */
    kind: text("kind").notNull().default("person"),
    name: text("name").notNull(),
    /** Lower case; null for a contact with no address. */
    email: text("email"),
    phone: text("phone"),
    company: text("company"),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    notes: text("notes").notNull().default(""),
    /** manual | csv | mailbox | bot */
    source: text("source").notNull().default("manual"),
    /** A person's user id, or "bot:<bot id>". */
    createdBy: text("created_by").notNull(),
    createdByLabel: text("created_by_label"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    uniqueIndex("contacts_space_email_idx").on(t.tenantId, t.spaceId, t.email),
    index("contacts_space_idx").on(t.tenantId, t.spaceId),
    index("contacts_name_idx").on(t.tenantId, t.name),
  ],
);

export interface ContactImportRow {
  kind?: string;
  name: string;
  email: string | null;
  phone?: string | null;
  company?: string | null;
  tags?: string[];
  notes?: string;
}

export const contactImports = pgTable(
  "contact_imports",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    spaceId: spaceIdColumn(),
    /** csv | mailbox */
    source: text("source").notNull(),
    /** The file's name or the mailbox's name. */
    sourceLabel: text("source_label").notNull(),
    /** The rows waiting; emptied once decided. */
    rows: jsonb("rows").$type<ContactImportRow[]>().notNull().default([]),
    rowCount: integer("row_count").notNull().default(0),
    /** pending | approved | rejected */
    status: text("status").notNull().default("pending"),
    added: integer("added").notNull().default(0),
    merged: integer("merged").notNull().default(0),
    requestedBy: text("requested_by").notNull(),
    requestedByLabel: text("requested_by_label"),
    decidedBy: text("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    index("contact_imports_status_idx").on(t.tenantId, t.status),
    index("contact_imports_space_idx").on(t.tenantId, t.spaceId),
  ],
);

export const WORK_TENANT_TABLES = ["tasks", "contacts", "contact_imports"] as const;
