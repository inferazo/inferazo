/**
 * Secure in-chat forms: a bot (or a Computers session at a 2-step code page) asks a person for a code, a one-off
 * password, an account number or similar. The person fills a small card; the values go to the bot's next tool call
 * (or are typed into the computer) and never into the model's messages, the conversation, a log or the activity log.
 *
 * Values are held only while needed: sealed (AES-256-GCM under APP_SECRET, bound to the row id and workspace) in
 * values_enc, each one removed the first time it is used, and all of them wiped 10 minutes after the form was
 * filled (expire_form_requests(), and every read checks expires_at too). Same rules as app-schema.ts: tenant_id on
 * every row, (tenant_id, id) primary key, RLS from rls.sql.
 */
import { boolean, index, jsonb, pgTable, primaryKey, text, timestamp, unique } from "drizzle-orm/pg-core";
import { organization } from "./auth-schema";

const tenantId = () =>
  text("tenant_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });
const ts = (name: string) => timestamp(name, { withTimezone: true });

export type FormFieldKind = "text" | "secret" | "code" | "number" | "choice";

export interface FormField {
  /** What the bot writes in a tool call's arguments to use the value: {{form:<key>}}. */
  key: string;
  label: string;
  kind: FormFieldKind;
  /** Why the bot needs it, shown under the field. */
  why?: string;
  /** For kind "choice". */
  choices?: string[];
}

export const formRequests = pgTable(
  "form_requests",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    /** bot (a bot run asked with form.request) | computer (a Computers session at a 2-step code page) */
    source: text("source").notNull(),
    botId: text("bot_id"),
    runId: text("run_id"),
    /** The form.request tool call the bot is waiting on. */
    toolCallId: text("tool_call_id"),
    roomId: text("room_id"),
    /** computer_sessions.id for a Computers form. */
    sessionId: text("session_id"),
    /** Who may fill it besides admins: the person whose run or session it is (null = admins only). */
    forUserId: text("for_user_id"),
    title: text("title").notNull(),
    fields: jsonb("fields").$type<FormField[]>().notNull(),
    /** pending | filled | used | cancelled | expired */
    status: text("status").notNull().default("pending"),
    /** The sealed values still unused (null once used, cancelled or expired). Never returned by any route. */
    valuesEnc: text("values_enc"),
    /** The bot was told the form was filled (or not): its tool result in the saved transcript is final. */
    answered: boolean("answered").notNull().default(false),
    filledBy: text("filled_by"),
    filledAt: ts("filled_at"),
    /** Pending: until a person fills it. Filled: until the values are wiped (10 minutes). */
    expiresAt: ts("expires_at").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    unique("form_requests_id_unique").on(t.id),
    index("form_requests_status_idx").on(t.tenantId, t.status, t.createdAt),
    index("form_requests_run_idx").on(t.tenantId, t.runId),
  ],
);

export const FORMS_TENANT_TABLES = ["form_requests"] as const;
