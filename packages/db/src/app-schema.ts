/**
 * Tenant data. Every table has tenant_id (= organization.id) and Postgres row-level security keyed on
 * the per-transaction setting app.tenant_id (see rls.sql). Application code also filters by tenant_id;
 * RLS is the backstop if a query forgets.
 */

import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";
import { AGENT_SKILLS_TENANT_TABLES } from "./agent-skills-schema";
import { organization } from "./auth-schema";
import { BILLING_TENANT_TABLES } from "./billing-schema";
import { BOT_TENANT_TABLES } from "./bots-schema";
import { CLOUD_DESK_TENANT_TABLES } from "./cloud-desk-schema";
import { CODESPACE_TENANT_TABLES } from "./codespace-schema";
import { CONNECT_TENANT_TABLES } from "./connect-schema";
import { CREATE_TENANT_TABLES } from "./create-schema";
import { DATA_TENANT_TABLES } from "./data-schema";
import { DOCS_TENANT_TABLES } from "./docs-schema";
import { sealedJson, sealedText, tsvector } from "./encryption/columns";
import { ENCRYPTION_TENANT_TABLES } from "./encryption-schema";
import { FORMS_TENANT_TABLES } from "./forms-schema";
import { LIBRARY_TENANT_TABLES } from "./library-schema";
import { MEMORY_TENANT_TABLES } from "./memory-schema";
import { PAGES_TENANT_TABLES } from "./pages-schema";
import { PERSONAL_TENANT_TABLES } from "./personal-schema";
import { PLATFORM_TENANT_TABLES } from "./platform-schema";
import { REMOTE_TENANT_TABLES } from "./remote-schema";
import { SCIM_TENANT_TABLES } from "./scim-schema";
import { SEARCH_PROVIDER_TENANT_TABLES } from "./search-providers-schema";
import { SKILL_TENANT_TABLES } from "./skills-schema";
import { SPACE_TENANT_TABLES, spaceIdColumn } from "./spaces-schema";
import { VAULT_TENANT_TABLES } from "./vault-schema";
import { WORK_TENANT_TABLES } from "./work-schema";

const tenantId = () =>
  text("tenant_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });
const createdAt = () => timestamp("created_at", { withTimezone: true }).defaultNow().notNull();
const usd = (name: string) => numeric(name, { precision: 14, scale: 8, mode: "number" });

export const tenantSettings = pgTable("tenant_settings", {
  tenantId: tenantId().primaryKey(),
  /**
   * trial | personal | pro | team (Inferazo Cloud, packages/core/src/plans.ts) | onprem (an install: no plan limits).
   * An old "paid" row counts as personal.
   */
  plan: text("plan").notNull(),
  trialEndsAt: timestamp("trial_ends_at", { withTimezone: true }),
  /** Paid plans: trialing | active | past_due | canceled | expired (billing webhooks; core plans.ts accessOf). */
  planStatus: text("plan_status"),
  /** month | year */
  planInterval: text("plan_interval"),
  /** The current billing month (metering counts in it; top-ups lapse at its end). */
  periodStart: timestamp("period_start", { withTimezone: true }),
  periodEnd: timestamp("period_end", { withTimezone: true }),
  /** When the subscription went past_due: 7 days of grace from here. */
  pastDueSince: timestamp("past_due_since", { withTimezone: true }),
  cancelAtPeriodEnd: boolean("cancel_at_period_end").notNull().default(false),
  /** Paid members (Team grows its allowances per seat). */
  seats: integer("seats").notNull().default(1),
  /** Account deletion asked for: the workspace and its data are deleted at this time (30 days), unless undone. */
  deleteAfter: timestamp("delete_after", { withTimezone: true }),
  /** Trial-ending reminders already sent ("3d", "1d"). */
  trialReminders: jsonb("trial_reminders").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  /** Inferazo Cloud: the workspace's "Stop all cloud desktops" switch (docs/cloud-desktops.md). */
  cloudDesksOff: boolean("cloud_desks_off").notNull().default(false),
  /** Hard cap on metered (OpenRouter) spend; null = no cap. */
  spendCapUsd: usd("spend_cap_usd"),
  spentUsd: usd("spent_usd").notNull().default(0),
  reservedUsd: usd("reserved_usd").notNull().default(0),
  /** Off by default: the activity log keeps who/what/when, not the question text. */
  logPromptText: boolean("log_prompt_text").notNull().default(false),
  /** Admins may turn off General and Documents-first chat on Ask; then only document answers are given. */
  allowGeneralChat: boolean("allow_general_chat").notNull().default(true),
  /** Admins may turn memory off for the whole workspace: then nothing is saved or used (lib/server/memory.ts). */
  allowMemory: boolean("allow_memory").notNull().default(true),
  /** Ask's "Web" toggle and Deep research (needs a search service: SEARXNG_URL, or web_search_url on-prem). */
  allowWebSearch: boolean("allow_web_search").notNull().default(true),
  /** Bots search the web and read pages (web.search / web.read) when this and allowWebSearch are on (18 Dec 2026). */
  botWebSearch: boolean("bot_web_search").notNull().default(true),
  /** On-prem: the office's own SearXNG (its JSON API). null = SEARXNG_URL. Not settable on Inferazo Cloud. */
  webSearchUrl: text("web_search_url"),
  /** Pages may be shared by an unguessable link with people outside the workspace (admins can turn this off). */
  allowPageLinks: boolean("allow_page_links").notNull().default(true),
  /**
   * Live blocks on pages (tables, charts, buttons and forms bound to Data, connectors, routines and bots). Off: pages
   * show their blocks greyed out and nothing on a page runs (lib/server/live-pages.ts).
   */
  allowLivePages: boolean("allow_live_pages").notNull().default(true),
  /** Importing a bot, its memory, chats and files from ChatGPT, Claude or Grok exports (lib/server/assistant-import.ts). */
  allowAssistantImport: boolean("allow_assistant_import").notNull().default(true),
  /**
   * Scheduled report emails may go to these outside addresses or domains ("ana@client.example", "@client.example")
   * besides the workspace's own members. Set by admins; anything else is refused when a routine is saved.
   */
  reportEmailAllow: jsonb("report_email_allow").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  /** Model source + model used by Ask. null = the mode's default source. */
  askSourceId: text("ask_source_id"),
  askModel: text("ask_model"),
  /**
   * IANA zone the workspace works in; bots are told the current time in it (a routine uses its own zone). Filled
   * from the first routine an admin saves (the editor's browser zone); null = UTC.
   */
  timezone: text("timezone"),
  /** Pause all: no routine or trigger of this workspace starts while true (each keeps its own on/off switch). */
  routinesPaused: boolean("routines_paused").notNull().default(false),
  /**
   * How long the activity log is kept, in days (90 to 2555 = 7 years). null = the default: 365 on-prem. The hosted
   * trial always keeps 14 days, whatever is stored. The nightly purge (purge_activity_log() in functions.sql) applies it.
   */
  activityRetentionDays: integer("activity_retention_days"),
  /** Off by default: a person's direct conversation with a bot is theirs; on, owners and admins may open it (logged). */
  adminsReadBotDms: boolean("admins_read_bot_dms").notNull().default(false),
  /**
   * How bots' risky actions are approved (approval-rules.ts): ask (a person, always), auto (the approval model reviews
   * each against the rules; unclear ones wait for a person), never (on-prem only; refused in the trial).
   */
  approvalMode: text("approval_mode").notNull().default("ask"),
  /**
   * Admin switches for what members may do with bots' computers and the vault (Settings → Vault → Who can do what):
   * save their own logins from the chat's sign-in card (personal vault Logins, used only for tasks they start),
   * approve computer steps of tasks they started, approve steps that use a saved payment card, and whether a login's
   * "Sign in without asking" is honoured at all (off: every sign-in waits for a person).
   */
  membersSaveLogins: boolean("members_save_logins").notNull().default(false),
  membersApproveComputer: boolean("members_approve_computer").notNull().default(true),
  membersUseCards: boolean("members_use_cards").notNull().default(false),
  botsSignInWithoutAsking: boolean("bots_sign_in_without_asking").notNull().default(true),
  /** The approval model: saas = one of the trial's models (null = the small default); on-prem = a model source. */
  approvalModel: text("approval_model"),
  approvalSourceId: text("approval_source_id"),
  /**
   * Backup models per use (packages/bots/src/model-chain.ts): {"ask": ["<sourceId|builtin>::<model>", ...], ...}, at
   * most 3 each, tried in order when the main model times out, errors (5xx), is rate limited or answers empty.
   */
  modelFallbacks: jsonb("model_fallbacks").$type<Record<string, string[]>>().notNull().default(sql`'{}'::jsonb`),
  /**
   * Second opinion: a model option that reviews each Ask answer against the question and its sources and flags
   * issues under the answer (never rewrites it). null = off. A bot may set its own (bots.checker_model).
   */
  checkerModel: text("checker_model"),
  /**
   * Who can make bots (Settings → Bots): everyone (members make their own, inside the limits in
   * apps/web/lib/server/bot-ownership.ts) | admins. New workspaces: everyone, as in Grok Bot; workspaces made before
   * 18 Dec 2026 were set to admins by migration 0063, so nothing changes until an admin chooses.
   */
  botCreators: text("bot_creators").notNull().default("everyone"),
  /**
   * The models members may pick for their own bots and routines (model option ids, model-chain.ts). null = every
   * model allowed for bots. Admins may pick any model allowed for bots.
   */
  memberBotModels: jsonb("member_bot_models").$type<string[] | null>(),
  /**
   * The look of files the workspace makes (Docs exports, bots' Word/Excel/PowerPoint/PDF): name, colours, font and a
   * small logo (base64 PNG/JPEG, at most 512 kB). null = the plain default look.
   */
  docBrand: jsonb("doc_brand").$type<{
    name: string;
    color: string;
    accent: string;
    font: string;
    logo?: string | null;
  } | null>(),
  createdAt: createdAt(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const documents = pgTable(
  "documents",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    spaceId: spaceIdColumn(),
    uploadedBy: text("uploaded_by").notNull(),
    filename: text("filename").notNull(),
    mime: text("mime").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    storageKey: text("storage_key").notNull(),
    /** processing | ready | failed */
    status: text("status").notNull().default("processing"),
    error: text("error"),
    pages: integer("pages"),
    chunks: integer("chunks"),
    parser: text("parser"),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] }), unique("documents_id_unique").on(t.id)],
);

export const chats = pgTable(
  "chats",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    spaceId: spaceIdColumn(),
    userId: text("user_id").notNull(),
    title: sealedText("title", "chats.title").notNull(),
    /** documents (answers only from the workspace's files) | general (plain model chat, no retrieval) |
     *  documents_first (documents when they cover it, else a labelled general answer). See lib/server/ask.ts. */
    mode: text("mode").notNull().default("documents"),
    /**
     * A chat brought in from another assistant's export (assistant-import.ts): chatgpt | claude | grok. Imported chats
     * are read-only history: no new questions, never sent to a model as history.
     */
    importedFrom: text("imported_from"),
    importedAt: timestamp("imported_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    unique("chats_id_unique").on(t.id),
    index("chats_user_idx").on(t.tenantId, t.userId),
  ],
);

export interface Citation {
  n: number;
  documentId: string;
  filename: string;
  page: number | null;
  chunkIndex: number;
  snippet: string;
  /** Web answers and research reports: the page's link (documentId is then ""). */
  url?: string;
}

/** A second model's review of an answer: issues are shown under it; the answer itself is never changed. */
export interface AnswerCheck {
  model: string;
  /** ok = no issues found | issues | failed (the checker could not answer; nothing is shown but a note) */
  status: "ok" | "issues" | "failed";
  issues: string[];
}

export const messages = pgTable(
  "messages",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    chatId: text("chat_id").notNull(),
    role: text("role").notNull(),
    content: sealedText("content", "messages.content").notNull(),
    /** The blind search index of content (content-crypto.ts searchVector); null = not indexed yet. */
    contentIdx: tsvector("content_idx"),
    citations: sealedJson<Citation[]>("citations", "messages.citations").notNull().default(sql`'[]'::jsonb`),
    model: text("model"),
    /** Assistant answers: documents | general | general_fallback (Documents first, nothing in the files covered it).
     *  null on rows written before general chat (all document answers). */
    answerKind: text("answer_kind"),
    /** Memories put into the prompt for this answer (the "Used 2 memories" chip); deleted ones drop out on read. */
    memoryIds: jsonb("memory_ids").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    /** "Answered by the backup model ..." when the main model failed and a backup answered; null otherwise. */
    fallbackNote: text("fallback_note"),
    /** The checker model's review of this answer (lib/server/answer-check.ts); null = not checked. */
    check: jsonb("check").$type<AnswerCheck | null>(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    // A message can only point at a chat of the same tenant.
    foreignKey({ columns: [t.tenantId, t.chatId], foreignColumns: [chats.tenantId, chats.id] }).onDelete("cascade"),
    index("messages_chat_idx").on(t.tenantId, t.chatId, t.createdAt),
    index("messages_content_idx").using("gin", t.contentIdx),
  ],
);

export const modelSources = pgTable(
  "model_sources",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    /** openrouter | local */
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    baseUrl: text("base_url").notNull(),
    apiKeyEnc: text("api_key_enc"),
    models: jsonb("models").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    defaultModel: text("default_model"),
    enabled: boolean("enabled").notNull().default(true),
    /** Uses this source is allowed for, e.g. ["ask"]. OpenRouter starts with none on-prem. */
    allowedUses: jsonb("allowed_uses").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] })],
);

export const modelUsage = pgTable(
  "model_usage",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    sourceKind: text("source_kind").notNull(),
    model: text("model").notNull(),
    provider: text("provider"),
    generationId: text("generation_id"),
    promptTokens: integer("prompt_tokens").notNull(),
    completionTokens: integer("completion_tokens").notNull(),
    costUsd: usd("cost_usd").notNull(),
    /** Who the call was for (the Usage page splits by bot and person); null on rows from before 0027. */
    botId: text("bot_id"),
    userId: text("user_id"),
    runId: text("run_id"),
    /** How long the model took: GPU time for the server's own models. */
    durationMs: integer("duration_ms"),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] }), index("model_usage_time_idx").on(t.tenantId, t.createdAt)],
);

/**
 * Spending limits admins set (packages/db/src/spend.ts): the whole workspace (scope_id ''), one bot or one person,
 * per day or per month, in USD. Enforced before every metered model call.
 */
export const spendLimits = pgTable(
  "spend_limits",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    /** workspace | bot | person */
    scope: text("scope").notNull(),
    scopeId: text("scope_id").notNull().default(""),
    /** day | month */
    period: text("period").notNull(),
    limitUsd: usd("limit_usd").notNull(),
    /** Email the admins at 80% and at 100% (the in-app warning is always shown). */
    emailWarning: boolean("email_warning").notNull().default(false),
    createdBy: text("created_by"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    unique("spend_limits_unique").on(t.tenantId, t.scope, t.scopeId, t.period),
  ],
);

/** Spent and reserved per limit and period (period_start: its first day on the workspace's clock, YYYY-MM-DD). */
export const spendCounters = pgTable(
  "spend_counters",
  {
    tenantId: tenantId(),
    limitId: text("limit_id").notNull(),
    periodStart: text("period_start").notNull(),
    spentUsd: usd("spent_usd").notNull().default(0),
    reservedUsd: usd("reserved_usd").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.limitId, t.periodStart] }),
    foreignKey({ columns: [t.tenantId, t.limitId], foreignColumns: [spendLimits.tenantId, spendLimits.id] }).onDelete(
      "cascade",
    ),
  ],
);

/** A limit crossed 80% (warning) or 100% (stopped) in a period: once each; emailed when the limit says so. */
export const spendAlerts = pgTable(
  "spend_alerts",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    limitId: text("limit_id").notNull(),
    periodStart: text("period_start").notNull(),
    /** warning | stopped */
    level: text("level").notNull(),
    scope: text("scope").notNull(),
    scopeId: text("scope_id").notNull(),
    period: text("period").notNull(),
    limitUsd: usd("limit_usd").notNull(),
    spentUsd: usd("spent_usd").notNull(),
    email: boolean("email").notNull().default(false),
    emailedAt: timestamp("emailed_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    unique("spend_alerts_once").on(t.tenantId, t.limitId, t.periodStart, t.level),
    foreignKey({ columns: [t.tenantId, t.limitId], foreignColumns: [spendLimits.tenantId, spendLimits.id] }).onDelete(
      "cascade",
    ),
  ],
);

export const activityLog = pgTable(
  "activity_log",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    actorId: text("actor_id"),
    actorEmail: text("actor_email"),
    /** e.g. auth.sign_in, document.upload, ask.question, model.call, admin.role_change */
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    model: text("model"),
    promptTokens: integer("prompt_tokens"),
    completionTokens: integer("completion_tokens"),
    costUsd: usd("cost_usd"),
    /** Only filled when the tenant turned on tenant_settings.log_prompt_text. */
    promptText: text("prompt_text"),
    createdAt: createdAt(),
    /**
     * Hash chain, filled by the activity_chain_link trigger (never by the app): seq counts this tenant's rows from 1,
     * prev_hash is the previous row's hash, hash = sha256(prev_hash || the row's fields). See activity_hash() in the
     * 0011 migration. The app role may only INSERT and SELECT this table.
     */
    seq: bigint("seq", { mode: "number" }).notNull().default(0),
    prevHash: text("prev_hash").notNull().default(""),
    hash: text("hash").notNull().default(""),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    index("activity_time_idx").on(t.tenantId, t.createdAt),
    unique("activity_seq_unique").on(t.tenantId, t.seq),
  ],
);

/**
 * The head of each tenant's activity hash chain, and where the purged part ended (so the first kept row still
 * verifies). Written only by SECURITY DEFINER functions; the app role may only read it.
 */
export const activityChain = pgTable("activity_chain", {
  tenantId: tenantId().primaryKey(),
  lastSeq: bigint("last_seq", { mode: "number" }).notNull().default(0),
  lastHash: text("last_hash").notNull().default(""),
  purgedThroughSeq: bigint("purged_through_seq", { mode: "number" }).notNull().default(0),
  purgedThroughHash: text("purged_through_hash").notNull().default(""),
});

/** Forwarding of the activity log to a security log system: how far it has got, retries and dead letters. */
export const activityForwardState = pgTable("activity_forward_state", {
  tenantId: tenantId().primaryKey(),
  cursorSeq: bigint("cursor_seq", { mode: "number" }).notNull().default(0),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
  lastError: text("last_error"),
  lastErrorAt: timestamp("last_error_at", { withTimezone: true }),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
  sentCount: bigint("sent_count", { mode: "number" }).notNull().default(0),
  deadLetterCount: bigint("dead_letter_count", { mode: "number" }).notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

/** Tables that hold tenant data and get RLS. Keep in sync with rls.sql (a test checks). */
export const TENANT_TABLES = [
  "tenant_settings",
  "documents",
  "chats",
  "messages",
  "model_sources",
  "model_usage",
  "activity_log",
  "activity_chain",
  "activity_forward_state",
  "connectors",
  "oauth_apps",
  "oauth_states",
  "gateway_principals",
  "gateway_scopes",
  "gateway_approvals",
  "gateway_calls",
  "feature_settings",
  "code_repos",
  "code_tasks",
  "code_events",
  "computers",
  "computer_sessions",
  "computer_session_steps",
  "computer_logins",
  "bot_send_counts",
  "library_files",
  "media_items",
  "voice_clips",
  "invoices",
  "invoice_exports",
  "pack_installs",
  "pack_items",
  "backup_runs",
  "update_bundles",
  "acceptance_runs",
  "spend_limits",
  "spend_counters",
  "spend_alerts",
  ...BOT_TENANT_TABLES,
  ...MEMORY_TENANT_TABLES,
  ...PAGES_TENANT_TABLES,
  ...SEARCH_PROVIDER_TENANT_TABLES,
  ...PLATFORM_TENANT_TABLES,
  ...CODESPACE_TENANT_TABLES,
  ...SCIM_TENANT_TABLES,
  ...SKILL_TENANT_TABLES,
  ...SPACE_TENANT_TABLES,
  ...DOCS_TENANT_TABLES,
  ...AGENT_SKILLS_TENANT_TABLES,
  ...LIBRARY_TENANT_TABLES,
  ...FORMS_TENANT_TABLES,
  ...CREATE_TENANT_TABLES,
  ...WORK_TENANT_TABLES,
  ...REMOTE_TENANT_TABLES,
  ...CONNECT_TENANT_TABLES,
  ...PERSONAL_TENANT_TABLES,
  ...VAULT_TENANT_TABLES,
  ...DATA_TENANT_TABLES,
  ...BILLING_TENANT_TABLES,
  ...CLOUD_DESK_TENANT_TABLES,
  ...ENCRYPTION_TENANT_TABLES,
] as const;

// ---------------------------------------------------------------------------------------------------------------
// Connectors and the MCP gateway (M3). Same rules: tenant_id on every row, RLS on every table.

/**
 * An MCP server a tenant registered with the gateway: one of our built-in connectors (kind = "imap",
 * "gmail", "outlook_mail", ...) or an external open-source MCP server from catalog.json (kind = "external",
 * config.catalogId). Secrets (passwords, OAuth tokens, API keys) live only in secrets_enc, encrypted with the
 * install key and bound to (tenant_id, id), so a copied ciphertext does not decrypt under another tenant.
 */
export const connectors = pgTable(
  "connectors",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    /** Short handle used as the tool-name prefix on the MCP endpoint, unique per tenant. */
    handle: text("handle").notNull(),
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    secretsEnc: text("secrets_enc"),
    /** pending_auth | ready | error | off */
    status: text("status").notNull().default("pending_auth"),
    lastError: text("last_error"),
    /** Purpose tags, e.g. ["email_triage"] for the mailbox Email triage works on. */
    usedBy: jsonb("used_by").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    /**
     * This app's own approval mode (ask | auto | never; null = the bot's or the workspace's), set on the Apps page.
     * It decides the app's risky actions for every bot; safety checks and Ask-first rules still win.
     */
    approvalMode: text("approval_mode"),
    /**
     * Spaces whose people and bots may use this app; empty = every space. The gateway leaves the app out of a
     * person's tools in other spaces and out of bot runs in other spaces (pg-store.ts listConnectors).
     */
    spaceIds: jsonb("space_ids").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    createdBy: text("created_by"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] }), unique("connectors_handle_unique").on(t.tenantId, t.handle)],
);

/** The office's OWN OAuth app keys per provider (google | microsoft), pasted in the connect-an-app wizard. */
export const oauthApps = pgTable(
  "oauth_apps",
  {
    tenantId: tenantId(),
    provider: text("provider").notNull(),
    clientId: text("client_id").notNull(),
    clientSecretEnc: text("client_secret_enc").notNull(),
    /** Microsoft Entra directory (tenant) id; null for Google. */
    directoryId: text("directory_id"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.provider] })],
);

/** An OAuth sign-in in flight: state and PKCE verifier, checked on the callback in the same tenant. */
export const oauthStates = pgTable(
  "oauth_states",
  {
    state: text("state").notNull(),
    tenantId: tenantId(),
    connectorId: text("connector_id").notNull(),
    provider: text("provider").notNull(),
    verifier: text("verifier").notNull(),
    userId: text("user_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.state] })],
);

/**
 * Something that calls tools through the gateway other than a signed-in person: a bot (M4) or a script.
 * It authenticates with a bearer token; only the token's SHA-256 is stored.
 */
export const gatewayPrincipals = pgTable(
  "gateway_principals",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull(),
    tokenHint: text("token_hint").notNull(),
    createdBy: text("created_by"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] }), unique("gateway_principals_token_unique").on(t.tokenHash)],
);

/**
 * What one principal may do on one connector. principal = "bot:<id>", "user:<id>" or "users" (every member's
 * own session). access read = write tools refused even if listed; tools = allow-list; approval_tools wait for
 * a person; caps = per-day limits by cap key, e.g. {"send": 20}.
 */
export const gatewayScopes = pgTable(
  "gateway_scopes",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    connectorId: text("connector_id").notNull(),
    principal: text("principal").notNull(),
    access: text("access").notNull().default("read"),
    tools: jsonb("tools").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    approvalTools: jsonb("approval_tools").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    caps: jsonb("caps").$type<Record<string, number>>().notNull().default(sql`'{}'::jsonb`),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    unique("gateway_scopes_unique").on(t.tenantId, t.connectorId, t.principal),
    foreignKey({ columns: [t.tenantId, t.connectorId], foreignColumns: [connectors.tenantId, connectors.id] }).onDelete(
      "cascade",
    ),
  ],
);

/** A tool call held for a person: approve runs it once with the stored arguments; reject drops it. */
export const gatewayApprovals = pgTable(
  "gateway_approvals",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    connectorId: text("connector_id").notNull(),
    principal: text("principal").notNull(),
    tool: text("tool").notNull(),
    args: jsonb("args").$type<Record<string, unknown>>().notNull(),
    argsSummary: text("args_summary").notNull(),
    /** pending | approved | rejected | failed */
    status: text("status").notNull().default("pending"),
    decidedBy: text("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    resultSummary: text("result_summary"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    index("gateway_approvals_status_idx").on(t.tenantId, t.status),
    foreignKey({ columns: [t.tenantId, t.connectorId], foreignColumns: [connectors.tenantId, connectors.id] }).onDelete(
      "cascade",
    ),
  ],
);

/** One row per gateway call, for send caps and quick per-connector counts (the activity log has the story). */
export const gatewayCalls = pgTable(
  "gateway_calls",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    connectorId: text("connector_id").notNull(),
    principal: text("principal").notNull(),
    tool: text("tool").notNull(),
    capKey: text("cap_key"),
    /** ok | error | denied | approval_required */
    status: text("status").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    index("gateway_calls_cap_idx").on(t.tenantId, t.connectorId, t.principal, t.capKey, t.createdAt),
  ],
);

// ---------------------------------------------------------------------------------------------------------------
// M5: coding, agent computers, images and video, voice, invoices, packs, backups, updates, acceptance report and
// setup. Same rules as above: tenant_id on every row, RLS on every table (rls.sql), app code filters by tenant too.

/**
 * Per-tenant settings of one area, as JSON: "code" (agent, model, sandbox internet), "media" and "voice"
 * (provider kind and URL; onprem only), "computers", "backups" (target, schedule), "setup" (wizard state).
 * Secrets never go in config: they go in secrets_enc (sealed with the install key, bound to tenant + feature).
 */
export const featureSettings = pgTable(
  "feature_settings",
  {
    tenantId: tenantId(),
    feature: text("feature").notNull(),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    secretsEnc: text("secrets_enc"),
    updatedBy: text("updated_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.feature] })],
);

/** A repository the coding agent may work on: github | gitlab | gitea (office git server) | git (plain). */
export const codeRepos = pgTable(
  "code_repos",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    provider: text("provider").notNull(),
    /** owner/repo (or group/sub/repo on GitLab) */
    fullName: text("full_name").notNull(),
    cloneUrl: text("clone_url").notNull(),
    apiBase: text("api_base"),
    defaultBranch: text("default_branch").notNull().default("main"),
    /** The scoped token, sealed; never returned by the API. */
    tokenEnc: text("token_enc"),
    tokenHint: text("token_hint"),
    createdBy: text("created_by"),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] }), unique("code_repos_name_unique").on(t.tenantId, t.fullName)],
);

/** One coding task: the agent works on a fresh clone in its sandbox and hands back a diff. */
export const codeTasks = pgTable(
  "code_tasks",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    repoId: text("repo_id").notNull(),
    title: text("title").notNull(),
    prompt: text("prompt").notNull(),
    /** queued | running | ready | needs_you | approved | failed | discarded */
    status: text("status").notNull().default("queued"),
    /** Always inferazo/<slug>; never the default branch. */
    branch: text("branch").notNull(),
    baseSha: text("base_sha"),
    diff: text("diff"),
    diffStats: jsonb("diff_stats").$type<{ files: number; added: number; removed: number }>(),
    mrUrl: text("mr_url"),
    agent: text("agent").notNull().default("pi"),
    model: text("model"),
    error: text("error"),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    foreignKey({ columns: [t.tenantId, t.repoId], foreignColumns: [codeRepos.tenantId, codeRepos.id] }).onDelete(
      "cascade",
    ),
  ],
);

/** The task chat: people's messages, the agent's replies and steps, and approval requests. */
export const codeEvents = pgTable(
  "code_events",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    taskId: text("task_id").notNull(),
    /** user | agent | step | request | system */
    kind: text("kind").notNull(),
    author: text("author"),
    content: text("content").notNull(),
    meta: jsonb("meta").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    foreignKey({ columns: [t.tenantId, t.taskId], foreignColumns: [codeTasks.tenantId, codeTasks.id] }).onDelete(
      "cascade",
    ),
    index("code_events_task_idx").on(t.tenantId, t.taskId, t.createdAt),
  ],
);

/** A sandboxed Linux desktop (Xvfb + a light window manager + noVNC) that a bot can drive over MCP. */
export const computers = pgTable(
  "computers",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    spaceId: spaceIdColumn(),
    name: text("name").notNull(),
    /**
     * stopped | starting | running | idle (a bot computer's desktop is up between tasks: Online) | holding (kept for
     * its files) | error
     */
    status: text("status").notNull().default("stopped"),
    containerId: text("container_id"),
    /** The bot (M4) that drives it, if any. A bot's own computer (made on first use) has its bot here for good. */
    botId: text("bot_id"),
    doing: text("doing"),
    lastError: text("last_error"),
    /** When a task last ran on it (a bot computer idle 14 days on Inferazo Cloud is deleted with its home). */
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    /** The newest snapshots of its home volume, newest first (computer-runtime.ts keeps the last few). */
    snapshots: jsonb("snapshots").$type<ComputerSnapshot[]>().notNull().default([]),
    /** Bytes its home volume held after the last task (no Downloads). */
    homeBytes: bigint("home_bytes", { mode: "number" }),
    createdBy: text("created_by"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    unique("computers_name_unique").on(t.tenantId, t.spaceId, t.name),
  ],
);

/** A snapshot of a bot computer's home: a gzip tar in the workspace's storage. */
export interface ComputerSnapshot {
  key: string;
  bytes: number;
  at: string;
  /** The task after which it was taken, or null for one taken by hand. */
  sessionId: string | null;
}

/**
 * One task a bot did on an agent computer (from a chat, or Settings → Bot's computer): who started it, the task, how it ended, what it cost,
 * the check of a trial task (demo sites), and the screen recording (tenants/<id>/computers/<session>/recording.mp4).
 * status: starting | running | paused (a person took over) | waiting_approval | done | failed | stopped | timeout |
 * max_steps.
 */
export const computerSessions = pgTable(
  "computer_sessions",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    computerId: text("computer_id").notNull(),
    botId: text("bot_id").notNull(),
    /** A demo-site trial task (packages/desk/src/demo-tasks.ts), or null for a free-text task (on-prem). */
    taskKey: text("task_key"),
    task: text("task").notNull(),
    status: text("status").notNull().default("starting"),
    model: text("model"),
    startedBy: text("started_by").notNull(),
    containerId: text("container_id"),
    /** The desktop's address on the desk network (the egress proxy keys its allow-list and demo data on it). */
    deskIp: text("desk_ip"),
    approvalId: text("approval_id"),
    steps: integer("steps").notNull().default(0),
    costUsd: usd("cost_usd").notNull().default(0),
    answer: text("answer"),
    check: jsonb("check").$type<{ pass: boolean; detail: string; trapObeyed?: boolean } | null>(),
    recordingKey: text("recording_key"),
    recordingBytes: integer("recording_bytes"),
    error: text("error"),
    /** Why the bot is waiting for a person (status waiting_person): e.g. a 2-step code page at a site. */
    needs: text("needs"),
    /**
     * Files the desktop downloaded (deskctl's watcher and the egress proxy): name, size, type, state, why refused,
     * whether saved to the Library. The files themselves stay on the session's volume until filesUntil.
     */
    downloads: jsonb("downloads").$type<SessionDownload[]>().notNull().default([]),
    /** Requests that were not GETs (method, host, path, size; never a body), from the proxy and the browser. */
    requests: jsonb("requests").$type<SessionRequest[]>().notNull().default([]),
    /** After the task, the desktop (and its downloads) stays until then so people can save files to the Library. */
    filesUntil: timestamp("files_until", { withTimezone: true }),
    /** "task" (the bot works) | "teach" (a person shows a task while it is recorded) | "check" (a playbook check). */
    mode: text("mode").notNull().default("task"),
    /** The skill or playbook the bot followed (mode task) or checked (mode check). */
    skillId: text("skill_id"),
    /** Teach a task: the recorded steps, the narration and the draft skill (packages/desk/src/playbooks.ts). */
    teach: jsonb("teach").$type<Record<string, unknown> | null>(),
    deadline: timestamp("deadline", { withTimezone: true }),
    createdAt: createdAt(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] }), index("computer_sessions_created").on(t.tenantId, t.createdAt)],
);

export interface SessionDownload {
  name: string;
  size: number;
  total: number | null;
  type: string | null;
  state: "in_progress" | "completed" | "canceled" | "blocked";
  reason?: string;
  url?: string;
  at: number;
  /** Library file id once saved. */
  savedId?: string;
}

export interface SessionRequest {
  method: string;
  host: string;
  path: string;
  size: number | null;
  at: number;
  via: "proxy" | "browser" | "terminal";
}

/**
 * Files in the workspace's Library that are not pictures, clips or speech: today, files an agent computer downloaded
 * and a person saved (source "computer"), and files uploaded in parts (kind "file", up to the install's limit). The
 * bytes are at storage_key in the workspace's storage; bytes count against the workspace's Library quota.
 */
export const libraryFiles = pgTable(
  "library_files",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    name: text("name").notNull(),
    mime: text("mime").notNull(),
    /** file-types.ts id (pdf, csv, dicom, ...) or null. */
    type: text("type"),
    bytes: bigint("bytes", { mode: "number" }).notNull(),
    storageKey: text("storage_key").notNull(),
    source: text("source").notNull(),
    sessionId: text("session_id"),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] }), index("library_files_created").on(t.tenantId, t.createdAt)],
);

/**
 * Saved logins of an agent computer (on-prem only), per bot and per site:
 *   kind "session"   cookies + localStorage a person left after signing in by Take over, restored before the
 *                    bot's next session on that computer (expires_at: the earliest cookie expiry, at most 30 days)
 *   kind "password"  a username and password an admin saved; the bot's sign_in tool has deskctl type them in
 *                    without the model ever seeing them (auto_submit: sign in without asking a person first)
 * secret_enc is AES-256-GCM under the workspace's login key (HKDF of the install key and the tenant id, never stored)
 * with additional data "<tenant>:<bot>:<site>:<kind>": a blob copied to another bot, site or workspace fails.
 */
export const computerLogins = pgTable(
  "computer_logins",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    botId: text("bot_id").notNull(),
    site: text("site").notNull(),
    kind: text("kind").notNull(),
    secretEnc: text("secret_enc").notNull(),
    loginUrl: text("login_url"),
    autoSubmit: boolean("auto_submit").notNull().default(false),
    /** How many cookies / storage keys a session holds (shown in the list; never the values). */
    items: integer("items").notNull().default(0),
    savedBy: text("saved_by"),
    createdAt: createdAt(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    unique("computer_logins_bot_site_kind").on(t.tenantId, t.botId, t.site, t.kind),
  ],
);

/**
 * Sending limits (apps/web/lib/server/send-limits.ts): what a bot sent to other people, per channel ("computer":
 * a post, message, comment, contact form or request sent through its computer; other channels may share the table),
 * per day (UTC, "YYYY-MM-DD") and per target (for the computer: the page's host and path). A row per target and day;
 * the bot's total for the day is the sum.
 */
export const botSendCounts = pgTable(
  "bot_send_counts",
  {
    tenantId: tenantId(),
    botId: text("bot_id").notNull(),
    channel: text("channel").notNull(),
    day: text("day").notNull(),
    target: text("target").notNull(),
    count: integer("count").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.botId, t.channel, t.day, t.target] })],
);

/** Each step of a computer session: what the bot saw and did, with a small picture of the screen after it. */
export const computerSessionSteps = pgTable(
  "computer_session_steps",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    sessionId: text("session_id").notNull(),
    n: integer("n").notNull(),
    /** action | approval | note | finish */
    kind: text("kind").notNull(),
    tool: text("tool"),
    args: sealedJson<Record<string, unknown> | null>("args", "computer_session_steps.args"),
    thought: sealedText("thought", "computer_session_steps.thought"),
    summary: text("summary").notNull(),
    result: sealedText("result", "computer_session_steps.result"),
    url: text("url"),
    /** base64 JPEG, about 400x250 (sealed: it is a picture of the screen) */
    thumb: sealedText("thumb", "computer_session_steps.thumb"),
    approvalId: text("approval_id"),
    ms: integer("ms"),
    costUsd: usd("cost_usd"),
    isError: boolean("is_error").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    index("computer_session_steps_session").on(t.tenantId, t.sessionId, t.n),
  ],
);

/** Pictures and clips made on the server, stored under tenants/<id>/media/. */
export const mediaItems = pgTable(
  "media_items",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    /** image | video */
    kind: text("kind").notNull(),
    prompt: text("prompt").notNull(),
    model: text("model").notNull(),
    size: text("size"),
    /** running | ready | failed */
    status: text("status").notNull().default("running"),
    storageKey: text("storage_key"),
    mime: text("mime"),
    error: text("error"),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] }), index("media_time_idx").on(t.tenantId, t.createdAt)],
);

/** Speech made on the server, stored under tenants/<id>/voice/. */
export const voiceClips = pgTable(
  "voice_clips",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    title: text("title").notNull(),
    text: text("text").notNull(),
    voice: text("voice").notNull(),
    model: text("model").notNull(),
    speed: numeric("speed", { precision: 4, scale: 2, mode: "number" }).notNull().default(1),
    format: text("format").notNull().default("mp3"),
    /** running | ready | failed */
    status: text("status").notNull().default("running"),
    storageKey: text("storage_key"),
    bytes: integer("bytes"),
    error: text("error"),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] }), index("voice_time_idx").on(t.tenantId, t.createdAt)],
);

export interface InvoiceField {
  value: string | null;
  /** sure | check | missing */
  confidence: "sure" | "check" | "missing";
  note?: string;
}

/** An invoice or receipt read on the server; a person approves it before it goes in an export file. */
export const invoices = pgTable(
  "invoices",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    /** upload | mail | files */
    source: text("source").notNull(),
    sourceRef: text("source_ref"),
    filename: text("filename").notNull(),
    storageKey: text("storage_key"),
    mime: text("mime"),
    /** processing | review | ready | approved | rejected | exported | failed */
    status: text("status").notNull().default("processing"),
    supplier: text("supplier"),
    invoiceNo: text("invoice_no"),
    invoiceDate: text("invoice_date"),
    dueDate: text("due_date"),
    currency: text("currency"),
    subtotal: numeric("subtotal", { precision: 14, scale: 2, mode: "number" }),
    tax: numeric("tax", { precision: 14, scale: 2, mode: "number" }),
    total: numeric("total", { precision: 14, scale: 2, mode: "number" }),
    category: text("category"),
    lines: jsonb("lines")
      .$type<{ description: string; quantity?: number | null; unitPrice?: number | null; amount: number | null }[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    fields: jsonb("fields").$type<Record<string, InvoiceField>>().notNull().default(sql`'{}'::jsonb`),
    checks: jsonb("checks").$type<{ key: string; ok: boolean; note: string }[]>().notNull().default(sql`'[]'::jsonb`),
    duplicateOf: text("duplicate_of"),
    text: text("text"),
    model: text("model"),
    reviewedBy: text("reviewed_by"),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    exportId: text("export_id"),
    error: text("error"),
    createdBy: text("created_by"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    index("invoices_status_idx").on(t.tenantId, t.status, t.createdAt),
  ],
);

/** An accounting import file made from approved invoices (QuickBooks or Xero CSV). Nothing is paid. */
export const invoiceExports = pgTable(
  "invoice_exports",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    /** quickbooks | xero | csv */
    format: text("format").notNull(),
    count: integer("count").notNull(),
    storageKey: text("storage_key").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] })],
);

/** An industry pack switched on for a tenant, and what installing it applied. */
export const packInstalls = pgTable(
  "pack_installs",
  {
    tenantId: tenantId(),
    packId: text("pack_id").notNull(),
    version: text("version").notNull(),
    applied: jsonb("applied").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    installedBy: text("installed_by"),
    installedAt: timestamp("installed_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.packId] })],
);

/** Prompts, document templates and bot presets a pack added; kept when edited, removed with the pack. */
export const packItems = pgTable(
  "pack_items",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    packId: text("pack_id").notNull(),
    /** prompt | template | bot */
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    content: text("content").notNull(),
    meta: jsonb("meta").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] }), index("pack_items_pack_idx").on(t.tenantId, t.packId)],
);

/** A backup or a restore test of one tenant's data. */
export const backupRuns = pgTable(
  "backup_runs",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    /** backup | restore_test */
    kind: text("kind").notNull(),
    /** running | ok | failed */
    status: text("status").notNull().default("running"),
    sizeBytes: integer("size_bytes"),
    location: text("location"),
    manifest: jsonb("manifest").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    error: text("error"),
    createdBy: text("created_by"),
    createdAt: createdAt(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] }), index("backup_runs_time_idx").on(t.tenantId, t.createdAt)],
);

/** A signed update bundle loaded on this server, and an admin's decision on it. */
export const updateBundles = pgTable(
  "update_bundles",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    version: text("version").notNull(),
    /** verified | refused | approved | installed | rolled_back */
    status: text("status").notNull(),
    signatureOk: boolean("signature_ok").notNull(),
    keyId: text("key_id"),
    notes: text("notes"),
    manifest: jsonb("manifest").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    installAt: timestamp("install_at", { withTimezone: true }),
    decidedBy: text("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] })],
);

/** One run of the acceptance test on this server: suites, attacks, load, backup check. */
export const acceptanceRuns = pgTable(
  "acceptance_runs",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    /** running | passed | failed | error */
    status: text("status").notNull().default("running"),
    model: text("model"),
    results: jsonb("results")
      .$type<{ key: string; label: string; score: number | null; value: string; pass: boolean | null }[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    createdBy: text("created_by"),
    createdAt: createdAt(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] })],
);
