/**
 * One person's own choices in one workspace: theme, density, default bot, notification choices, the Get started
 * checklist they dismissed, messages they marked unread and when they last cleared Needs attention. One row per
 * person per workspace. Same rules as app-schema.ts: tenant_id on every row, RLS from rls.sql; every query also
 * filters by user_id (a person reads and writes only their own row).
 */
import { jsonb, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { organization } from "./auth-schema";

export interface UserPrefs {
  theme?: "light" | "dark" | "system";
  density?: "comfortable" | "compact";
  /** Ask's accent: the open bot's own colour (default, as in Grok Bot) or one fixed colour. */
  accent?: "bot" | "blue" | "amber" | "grey";
  /** Bot conversations send on Cmd/Ctrl+Enter (Enter makes a new line) instead of on Enter. */
  sendWithMod?: boolean;
  /** The bot the Bots page opens on and Ask suggests first. */
  defaultBotId?: string | null;
  /** Phone/desktop notifications (push): which kinds this person wants. Missing = on. */
  notify?: { approvals?: boolean; mentions?: boolean };
  /** The Get started checklist was dismissed at this time (ISO). */
  getStartedDismissedAt?: string | null;
  /** Room messages this person marked unread (ids, newest last, at most 200). */
  unread?: string[];
  /** My reactions to messages (message id → emoji), newest last, at most 300. Only I see them. */
  reactions?: Record<string, string>;
  /** Failed runs and mentions older than this no longer count in Needs attention (ISO). */
  attentionClearedAt?: string | null;
  /**
   * Inferazo Connect (Settings → Permissions → Network): route this person's bots' browsing through their connected
   * computer; and the addresses on their own network bots may open through it (each opening asks them first).
   */
  connect?: { route?: boolean; local?: string[] };
}

export const userPrefs = pgTable(
  "user_prefs",
  {
    tenantId: text("tenant_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    prefs: jsonb("prefs").$type<UserPrefs>().notNull().default({}),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.userId] })],
);

export const PERSONAL_TENANT_TABLES = ["user_prefs"] as const;
