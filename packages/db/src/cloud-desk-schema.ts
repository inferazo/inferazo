/**
 * Cloud desktops (docs/cloud-desktops.md): an install on the customer's own server rents bot desktops on Inferazo
 * Cloud. Two sides, two sets of tables (both tenant tables, under RLS):
 *
 * On Inferazo Cloud (INFERAZO_MODE=saas), tenant = the cloud workspace that pays:
 * - cloud_desk_links: one row per linked install. Only the SHA-256 of the install's token is kept.
 * - cloud_desk_pair_codes: short-lived codes a person makes in the cloud workspace and types into their install
 *   (only the hash is kept, 10 minutes, one use).
 * - cloud_desk_runs: every desktop started for a linked install: metering (minutes), concurrency, sends a day and
 *   the audit trail.
 *
 * On the install (onprem), tenant = the install's workspace:
 * - cloud_desk_accounts: the link to the cloud account: its URL, the token sealed with the install's key, and the
 *   Desktops choice (this server, or Inferazo Cloud desktops).
 */
import { boolean, index, integer, pgTable, primaryKey, text, timestamp, unique } from "drizzle-orm/pg-core";
import { organization } from "./auth-schema";

const ts = (name: string) => timestamp(name, { withTimezone: true });
const tenantId = () =>
  text("tenant_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });

export const cloudDeskLinks = pgTable(
  "cloud_desk_links",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    /** The install's name, as given when it paired (shown in the cloud workspace). */
    name: text("name").notNull(),
    /** SHA-256 hex of the install's bearer token. */
    tokenHash: text("token_hash").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: ts("created_at").defaultNow().notNull(),
    lastSeenAt: ts("last_seen_at"),
    revokedAt: ts("revoked_at"),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] }), unique("cloud_desk_links_token").on(t.tokenHash)],
);

export const cloudDeskPairCodes = pgTable(
  "cloud_desk_pair_codes",
  {
    tenantId: tenantId(),
    /** SHA-256 hex of the code. */
    codeHash: text("code_hash").notNull(),
    createdBy: text("created_by").notNull(),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.codeHash] }), unique("cloud_desk_pair_codes_hash").on(t.codeHash)],
);

export const cloudDeskRuns = pgTable(
  "cloud_desk_runs",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    linkId: text("link_id").notNull(),
    /** The install's key for the computer (its home volume name): one persistent desktop home per key. */
    homeKey: text("home_key").notNull(),
    containerId: text("container_id"),
    /** task | maintenance */
    kind: text("kind").notNull().default("task"),
    startedAt: ts("started_at").defaultNow().notNull(),
    endedAt: ts("ended_at"),
    /** Held steps done (sends), for the sends-a-day cap. */
    sends: integer("sends").notNull().default(0),
    /** A CAPTCHA or bot check is on the screen: actions wait until a person takes over. */
    botCheck: boolean("bot_check").notNull().default(false),
    /** Why it ended: stopped, killed (kill switch), hours (allowance used up), unlinked, lost. */
    endReason: text("end_reason"),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    index("cloud_desk_runs_open").on(t.tenantId, t.endedAt),
    index("cloud_desk_runs_link").on(t.tenantId, t.linkId),
  ],
);

export const cloudDeskAccounts = pgTable("cloud_desk_accounts", {
  tenantId: tenantId().primaryKey(),
  /** The cloud's address, e.g. https://app.inferazo.com. */
  cloudUrl: text("cloud_url").notNull(),
  /** The link's id on the cloud. */
  linkId: text("link_id").notNull(),
  /** The bearer token, sealed with the install's key (bound to this workspace). */
  tokenEnc: text("token_enc").notNull(),
  /** The cloud workspace's name, for the settings page. */
  accountName: text("account_name").notNull(),
  /** Desktops: false = this server, true = Inferazo Cloud desktops. */
  useCloud: boolean("use_cloud").notNull().default(true),
  /** Keep the bots' sign-ins (the browser profile) on the cloud desktops. Off: signed out after every task. */
  keepSignIns: boolean("keep_sign_ins").notNull().default(false),
  linkedBy: text("linked_by").notNull(),
  linkedAt: ts("linked_at").defaultNow().notNull(),
});

export const CLOUD_DESK_TENANT_TABLES = [
  "cloud_desk_links",
  "cloud_desk_pair_codes",
  "cloud_desk_runs",
  "cloud_desk_accounts",
] as const;
