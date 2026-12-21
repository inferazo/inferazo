/**
 * One vault (Settings → Vault, like Grok Bot's): logins a bot's computer signs in with, payment cards (people see them
 * and approve each use; a bot never uses one by itself), contacts (name, email, phone, address for forms), API keys,
 * secrets (an account number a bot fills in) and 2-step backup notes. Saved browser sessions (cookies) stay in
 * computer_logins: they are the state of one bot's computer, not an item.
 *
 * - secret_enc: the values, AES-256-GCM under a per-workspace key derived from the install key (never stored), bound to
 *   "<tenant>:<id>:<kind>" so a blob copied to another row or workspace does not open (packages/gateway/src/vault-items.ts).
 * - Values never reach a model, a step log, the activity log or a server log: a bot names an item ({{vault:Name}} in a
 *   tool's arguments, or fill_from_vault on its computer) and the gateway puts the value in just before the call and
 *   takes it out of the result. Every use is an activity entry (item, bot, where), never the value.
 * - bot_ids: the bots that may use the item. use_in: the connector handles where {{vault:...}} may be filled in;
 *   sites: where fill_from_vault may type it on a computer (empty = any site the computer may open).
 * - kind "backup_codes": a person's own 2-step backup notes. Only that person (owner_id) sees them; never any bot.
 */
import { boolean, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique } from "drizzle-orm/pg-core";
import { organization } from "./auth-schema";
import { spaceIdColumn } from "./spaces-schema";

const tenantId = () =>
  text("tenant_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });

export const vaultItems = pgTable(
  "vault_items",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    /** login | payment | contact | api_key | secret | backup_codes */
    /** The space it belongs to (Spaces): only that space's people and bots see or use it. */
    spaceId: spaceIdColumn(),
    kind: text("kind").notNull(),
    /** What bots and people call it ("Stripe key", "Client account number"). Not secret. Unique in the workspace. */
    name: text("name").notNull(),
    /** A note bots may read (what it is for). Never a value. */
    note: text("note"),
    secretEnc: text("secret_enc").notNull(),
    /** The field names inside (contact: name, email, phone, address ...). Not their values. */
    fields: jsonb("fields").$type<string[]>().notNull().default([]),
    botIds: jsonb("bot_ids").$type<string[]>().notNull().default([]),
    useIn: jsonb("use_in").$type<string[]>().notNull().default([]),
    sites: jsonb("sites").$type<string[]>().notNull().default([]),
    /** backup_codes: the one person who sees it. */
    ownerId: text("owner_id"),
    createdBy: text("created_by").notNull(),
    createdByEmail: text("created_by_email"),
    /** manual | csv | bitwarden | 1password */
    source: text("source").notNull().default("manual"),
    useCount: integer("use_count").notNull().default(0),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    // Logins (kind "login"): the site a bot's computer signs in to with it (sign_in), never typed by the model.
    /** login: the host it signs in to. */
    site: text("site"),
    /** login: the sign-in page's address (optional). */
    loginUrl: text("login_url"),
    /** login: "Sign in without asking". Off: each sign-in waits for a person (Settings → Permissions floor). */
    autoSubmit: boolean("auto_submit").notNull().default(false),
    /** login: the password lives in a connected password manager (bitwarden | 1password | password_manager), fetched
     *  at each sign-in; the value here is only the item's reference. */
    linked: text("linked"),
    /**
     * A login moved here from computer_logins by migration 0051 keeps its sealed blob as it was, opened with the
     * computer-login key and binding "<tenant>:<legacy_bot_id>:<site>:<password|vault_item>"; null for every item
     * saved here (vault key, binding "<tenant>:<id>:<kind>"). Re-saving the value clears it.
     */
    legacyBotId: text("legacy_bot_id"),
    /** payment: what people see of a card without opening it (brand, last 4 digits, expiry). Never the number. */
    display: jsonb("display").$type<Record<string, string>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    unique("vault_items_name_idx").on(t.tenantId, t.spaceId, t.ownerId, t.name).nullsNotDistinct(),
    index("vault_items_space_idx").on(t.tenantId, t.spaceId),
    index("vault_items_kind_idx").on(t.tenantId, t.kind),
  ],
);

export const VAULT_TENANT_TABLES = ["vault_items"] as const;
