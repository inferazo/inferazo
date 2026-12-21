/**
 * Milestone 4: bots, runs, approvals, routines, chat rooms, the job queue and the clinical scribe.
 * Same rules as app-schema.ts: tenant_id on every row, (tenant_id, id) primary keys, RLS from rls.sql.
 */

import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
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
import { organization } from "./auth-schema";
import { sealedJson, sealedText, tsvector } from "./encryption/columns";
import { spaceIdColumn } from "./spaces-schema";

const tenantId = () =>
  text("tenant_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });
const createdAt = () => timestamp("created_at", { withTimezone: true }).defaultNow().notNull();
const ts = (name: string) => timestamp(name, { withTimezone: true });

/** Per-connector access a bot is given through the MCP gateway. */
export type BotScope = "read" | "read_write";

/** Who may use a bot: everyone, or the listed people (user ids) and SCIM groups (scim_groups ids). */
export interface BotAccess {
  mode: "everyone" | "selected";
  userIds?: string[];
  groupIds?: string[];
}

export const bots = pgTable(
  "bots",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    spaceId: spaceIdColumn(),
    name: text("name").notNull(),
    /** The bot's job, in plain words; becomes its system prompt. */
    instructions: text("instructions").notNull(),
    /** null = the mode's default model (Qwen4 35B-A3B). */
    model: text("model"),
    /** On-prem: a model source id; null = this server's own model. */
    modelSourceId: text("model_source_id"),
    /** Second opinion for this bot's replies: a model option id; null = the workspace's checker (if any). */
    checkerModel: text("checker_model"),
    /**
     * This bot's own backup model (a model option id), tried first when its model cannot answer, before the
     * workspace's backups for bots (model-chain.ts). null = only the workspace's backups.
     */
    backupModel: text("backup_model"),
    /**
     * Who may change the bot besides its owner (created_by) and admins: people (user ids) and SCIM groups. They can
     * edit it but not delete it or change this list. Everyone who can edit can also use it.
     */
    editors: jsonb("editors").$type<{ userIds?: string[]; groupIds?: string[] }>().notNull().default(sql`'{}'::jsonb`),
    /** connector -> read | read_write. A connector not listed is not reachable at all. */
    scopes: jsonb("scopes").$type<Record<string, BotScope>>().notNull().default(sql`'{}'::jsonb`),
    /** Effects that wait for a person. send, submit, buy and delete are always added (rules every bot follows). */
    approvalEffects: jsonb("approval_effects").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    /** Daily cap on send-type actions (rolling 24 hours), counted when they actually run. */
    sendCapPerDay: integer("send_cap_per_day").notNull().default(20),
    maxMinutes: integer("max_minutes").notNull().default(10),
    maxToolCalls: integer("max_tool_calls").notNull().default(40),
    enabled: boolean("enabled").notNull().default(true),
    /** The bot's picture: a drawn character, an uploaded image or a colour with letters. null = made from its name. */
    avatar: jsonb("avatar").$type<{
      color: string;
      glyph: string;
      shape?: "circle" | "square" | "hexagon" | "flower";
      /** One of the drawn characters (apps/web/lib/bot-avatar.ts CHARACTERS). */
      character?: string;
      /** An uploaded picture, shrunk in the browser: a small PNG/JPEG/WebP data: URL. */
      image?: string;
    } | null>(),
    /** How this bot's risky actions are approved: ask | auto | never. null = the workspace setting (approval-rules.ts). */
    /** The bot's voice in calls and read-aloud answers, as Grok Bot keeps it per bot (18 Dec 2026): a speech-service
     * voice id and a speed (0.8-1.25). Null: the service's first voice at normal speed. */
    voice: jsonb("voice").$type<{ id: string; speed: number }>(),
    approvalMode: text("approval_mode"),
    /**
     * Who may use the bot (talk to it, @mention it, run it): everyone in the workspace, or the people and SCIM groups
     * listed. Owners and admins always may. Checked by the API and, for every run a person starts, by the database
     * (bot_run_access trigger, functions.sql).
     */
    access: jsonb("access").$type<BotAccess>().notNull().default(sql`'{"mode":"everyone"}'::jsonb`),
    /** private: each person has their own conversation with the bot | shared: one conversation for everyone who may use it */
    conversations: text("conversations").notNull().default("private"),
    /** off | low | high; null = the model's default. The broker maps it to the provider's reasoning settings. */
    thinking: text("thinking"),
    /** One or two sentences other bots read about this bot ("how other bots see it"), e.g. in a room with several bots. */
    profile: text("profile").notNull().default(""),
    /**
     * Teams (team.ts): the department the bot works in ("Finance"), its role in words ("Researcher"), the bot it
     * reports to (its lead, in the same space) and whether it may hand work to other bots (team.delegate).
     * "@Finance" in a room goes to that department's lead.
     */
    department: text("department"),
    teamRole: text("team_role").notNull().default(""),
    leadBotId: text("lead_bot_id"),
    coordinator: boolean("coordinator").notNull().default(false),
    /** web.search and web.read (packages/bots/src/web-tool.ts); on for every bot unless an admin switches it off. */
    webSearch: boolean("web_search").notNull().default(true),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    unique("bots_id_unique").on(t.id),
    unique("bots_space_name_unique").on(t.tenantId, t.spaceId, t.name),
  ],
);

export const botRuns = pgTable(
  "bot_runs",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    spaceId: spaceIdColumn(),
    botId: text("bot_id").notNull(),
    routineId: text("routine_id"),
    roomId: text("room_id"),
    /** manual | mention | schedule | email.new | document.new */
    trigger: text("trigger").notNull(),
    input: sealedText("input", "bot_runs.input").notNull(),
    /** queued | running | waiting_approval | done | failed | stopped | expired */
    status: text("status").notNull().default("queued"),
    /** pi agent transcript, kept so a paused run can resume after an approval. */
    messages: sealedJson<unknown[]>("messages", "bot_runs.messages").notNull().default(sql`'[]'::jsonb`),
    result: sealedText("result", "bot_runs.result"),
    error: text("error"),
    /** Why the broker stopped it early: "budget" (a spending limit refused a model call) ends it as paused_budget. */
    stopReason: text("stop_reason"),
    toolCalls: integer("tool_calls").notNull().default(0),
    modelCalls: integer("model_calls").notNull().default(0),
    costUsd: numeric("cost_usd", { precision: 14, scale: 8, mode: "number" }).notNull().default(0),
    /** sha256 of the run token the sandbox uses with the broker; cleared when the run stops. */
    tokenHash: text("token_hash"),
    createdBy: text("created_by"),
    createdAt: createdAt(),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    unique("bot_runs_id_unique").on(t.id),
    foreignKey({ columns: [t.tenantId, t.botId], foreignColumns: [bots.tenantId, bots.id] }).onDelete("cascade"),
    index("bot_runs_bot_idx").on(t.tenantId, t.botId, t.createdAt),
    index("bot_runs_token_idx").on(t.tokenHash),
  ],
);

export const botSteps = pgTable(
  "bot_steps",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    runId: text("run_id").notNull(),
    botId: text("bot_id").notNull(),
    /** model | tool | approval | note */
    kind: text("kind").notNull(),
    tool: text("tool"),
    effect: text("effect"),
    args: sealedJson<Record<string, unknown>>("args", "bot_steps.args"),
    /** ok | error | blocked | pending | refused */
    status: text("status").notNull(),
    detail: sealedText("detail", "bot_steps.detail"),
    /** Who let a risky action go ahead or made it wait: person | rule | reviewer | safety (approval-rules.ts). */
    reviewedBy: text("reviewed_by"),
    /** The one-line reason the rule or the approval model gave, shown on the step and in the activity log. */
    reviewReason: text("review_reason"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    foreignKey({ columns: [t.tenantId, t.runId], foreignColumns: [botRuns.tenantId, botRuns.id] }).onDelete("cascade"),
    index("bot_steps_run_idx").on(t.tenantId, t.runId, t.createdAt),
    index("bot_steps_send_idx").on(t.tenantId, t.botId, t.effect, t.createdAt),
  ],
);

export const botApprovals = pgTable(
  "bot_approvals",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    runId: text("run_id").notNull(),
    botId: text("bot_id").notNull(),
    roomId: text("room_id"),
    toolCallId: text("tool_call_id").notNull(),
    tool: text("tool").notNull(),
    effect: text("effect").notNull(),
    args: jsonb("args").$type<Record<string, unknown>>().notNull(),
    /** What the action does in plain words, when the tool can say (e.g. a new routine's schedule and room). */
    summary: text("summary"),
    /** pending | approved | rejected | expired | failed */
    status: text("status").notNull().default("pending"),
    decidedBy: text("decided_by"),
    decidedAt: ts("decided_at"),
    result: text("result"),
    /** Why it waits for a person (the rule, the approval model's reason, or a safety check). null = Ask mode. */
    reviewReason: text("review_reason"),
    /**
     * A draft card's fields as the person edited them before Send (drafts.ts); the action runs with these merged over
     * args, and the bot is told the person's version. null = sent as the bot wrote it.
     */
    editedArgs: jsonb("edited_args").$type<Record<string, unknown>>(),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    unique("bot_approvals_id_unique").on(t.id),
    foreignKey({ columns: [t.tenantId, t.runId], foreignColumns: [botRuns.tenantId, botRuns.id] }).onDelete("cascade"),
    index("bot_approvals_status_idx").on(t.tenantId, t.status, t.createdAt),
  ],
);

/**
 * Approval rules (approval-rules.ts): "Ask first" and "Never ask" rules an admin writes, in plain words (matched by
 * the approval model) or structured on a tool with optional conditions (matched in code first). A bot may suggest a
 * rule after people approved the same kind of action several times; it stays "suggested" until an admin accepts it.
 */
export const approvalRules = pgTable(
  "approval_rules",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    /** null = every bot in the workspace. */
    botId: text("bot_id"),
    /** ask | never */
    kind: text("kind").notNull(),
    /** Plain-language rule; null for a structured rule. */
    text: text("text"),
    /** Structured: a tool name ("outlook.send_message"), a connector ("outlook.*") or an effect ("effect:send"). */
    tool: text("tool"),
    /** Structured conditions: {recipientDomain?: {notIn|in: string[]}, amountOver?: number, site?: string, channel?: string} */
    conditions: jsonb("conditions").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    /** active | suggested | dismissed */
    status: text("status").notNull().default("active"),
    /** For a suggestion: the bot that asked and how many approvals it saw. */
    suggestedByBotId: text("suggested_by_bot_id"),
    evidence: integer("evidence"),
    createdBy: text("created_by"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] }), index("approval_rules_status_idx").on(t.tenantId, t.status)],
);

export const routines = pgTable(
  "routines",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    spaceId: spaceIdColumn(),
    botId: text("bot_id").notNull(),
    name: text("name").notNull(),
    /** schedule | email.new | webhook | document.new | watch.folder | watch.url (triggers.ts in @inferazo/bots) */
    trigger: text("trigger").notNull(),
    /**
     * The trigger's settings: email.new {connectorId, from?, subjectContains?, hasAttachment?}; document.new
     * {nameContains?}; watch.folder {connectorId, folder?, nameContains?}; watch.url {url, everyMinutes};
     * webhook {hmac}. Email draft delivery: {draftConnectorId}.
     */
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    /** Where the result goes: room (room_id; none set = run history only) | email_draft | none. */
    deliver: text("deliver").notNull().default("room"),
    /** Scheduled report: each finished run's reply becomes the newest version of this routine's report page. */
    reportPage: boolean("report_page").notNull().default(false),
    /** ...and is emailed to these addresses (workspace members, or outside ones on tenant_settings.report_email_allow). */
    reportEmailTo: jsonb("report_email_to").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    /** Webhook: sha256 of the secret token in the trigger's URL (looked up by routine_by_hook()). */
    hookTokenHash: text("hook_token_hash"),
    /** Webhook with HMAC: the signing secret, sealed with the install key bound to this tenant and routine. */
    hookSecretEnc: text("hook_secret_enc"),
    /** What a polled trigger saw last time (mail ids, file versions, a page hash), so only changes fire it. */
    state: jsonb("state").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    lastFiredAt: ts("last_fired_at"),
    /** 5-field cron, read as wall-clock time in `timezone`, for trigger = schedule. */
    cron: text("cron"),
    /** IANA time zone the cron and the night queue are read in (the editor's own zone). Old rows: UTC. */
    timezone: text("timezone").notNull().default("UTC"),
    /** A one-off routine: the instant it fires (cron is null). After it fires next_run_at stays null: "Finished". */
    runAt: ts("run_at"),
    instructions: text("instructions").notNull(),
    roomId: text("room_id"),
    maxMinutes: integer("max_minutes").notNull().default(10),
    maxToolCalls: integer("max_tool_calls").notNull().default(40),
    /** This routine's own model (a model option id, model-chain.ts); null = the bot's model. */
    model: text("model"),
    /** Only between 20:00 and 06:00 in `timezone` (the night queue). */
    nightOnly: boolean("night_only").notNull().default(false),
    enabled: boolean("enabled").notNull().default(true),
    nextRunAt: ts("next_run_at"),
    lastRunId: text("last_run_id"),
    /** The gallery template it was made from (apps/web/lib/routine-templates.ts), shown as the playbook it serves. */
    templateId: text("template_id"),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    unique("routines_id_unique").on(t.id),
    foreignKey({ columns: [t.tenantId, t.botId], foreignColumns: [bots.tenantId, bots.id] }).onDelete("cascade"),
    index("routines_due_idx").on(t.nextRunAt),
    unique("routines_hook_unique").on(t.hookTokenHash),
  ],
);

/**
 * Every time something reached a trigger: fired (a run started), or why not (filtered, rate_limited, loop, busy,
 * bad_signature, error). The Routines page shows these as the trigger's history.
 */
export const triggerEvents = pgTable(
  "trigger_events",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    routineId: text("routine_id").notNull(),
    /** fired | drafted | filtered | rate_limited | loop | busy | bad_signature | error */
    status: text("status").notNull(),
    /** Plain words: "Email from a@b.c: Invoice 12", "notes.txt changed". Never the payload itself. */
    summary: text("summary").notNull(),
    runId: text("run_id"),
    /** What the event was about, for delivery: the message id an email draft replies to. */
    ref: text("ref"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    foreignKey({ columns: [t.tenantId, t.routineId], foreignColumns: [routines.tenantId, routines.id] }).onDelete(
      "cascade",
    ),
    index("trigger_events_routine_idx").on(t.tenantId, t.routineId, t.createdAt),
  ],
);

export const rooms = pgTable(
  "rooms",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    spaceId: spaceIdColumn(),
    /** URL name, e.g. general, filings. Unique per tenant. */
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    /** User ids who can see the room; empty = everyone in the workspace. */
    memberIds: jsonb("member_ids").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    /** Bots in the room; only these answer @mentions here. */
    botIds: jsonb("bot_ids").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    /**
     * room | dm. A dm is one person's direct conversation with one bot (Ask → Bots → the bot's page): only that person
     * sees it, and admins only when the workspace lets them (tenant_settings.admins_read_bot_dms).
     */
    kind: text("kind").notNull().default("room"),
    dmUserId: text("dm_user_id"),
    dmBotId: text("dm_bot_id"),
    /** Last message seq the dm's person has seen (the unread dot in the bot list). */
    readSeq: bigint("read_seq", { mode: "number" }).notNull().default(0),
    /** Per-conversation choices, e.g. { voice: "af_heart" } for voice chat. */
    prefs: jsonb("prefs")
      .$type<{ voice?: string; speed?: number; language?: string; mode?: "handsfree" | "ptt" }>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    unique("rooms_id_unique").on(t.id),
    unique("rooms_space_slug_unique").on(t.tenantId, t.spaceId, t.slug),
    // A bot's conversations go with it.
    foreignKey({ columns: [t.tenantId, t.dmBotId], foreignColumns: [bots.tenantId, bots.id] }).onDelete("cascade"),
  ],
);

export type RoomAttachment =
  | { type: "document"; id: string; name: string }
  /** The "Asked @Computer helper" event line (bots.ask): which bot was asked, shown as a chip with its picture. */
  | { type: "handoff"; botId: string; botName: string }
  /** The pages a bot read or cited with web.search / web.read, shown as link chips under its reply. */
  | { type: "sources"; items: { url: string; site: string; title: string }[] }
  /** A first-week check-in (packages/bots/src/checkins.ts): shows its "Stop check-ins" link. */
  | { type: "checkin"; routineId: string }
  /** Select-to-reply: the part of an earlier message this one answers (shown above it, linked to the source). */
  | { type: "quote"; messageId: string; text: string; author: string }
  | {
      type: "computer";
      sessionId: string;
      /** status: the one live line under "On it", replaced in place and hidden (done) when the answer comes. */
      kind: "progress" | "status" | "approval" | "needs" | "signin" | "signup" | "result";
      approvalId?: string;
      /** The site a sign-in or sign-up card is for (kind signin, signup). */
      site?: string;
      /** A status line whose task ended: no longer shown. */
      done?: boolean;
    };

export const roomMessages = pgTable(
  "room_messages",
  {
    /** Monotonic per database; the live stream resumes from the last seq a client saw. */
    seq: bigserial("seq", { mode: "number" }).notNull(),
    id: text("id").notNull(),
    tenantId: tenantId(),
    roomId: text("room_id").notNull(),
    /** user | bot | system */
    authorType: text("author_type").notNull(),
    authorId: text("author_id"),
    authorName: text("author_name").notNull(),
    body: sealedText("body", "room_messages.body").notNull(),
    /** The blind search index of body (content-crypto.ts searchVector); null = not indexed yet. */
    bodyIdx: tsvector("body_idx"),
    runId: text("run_id"),
    approvalId: text("approval_id"),
    /** A secure form the bot asked a person to fill (form_requests); the card shows under this message. */
    formId: text("form_id"),
    /**
     * A bot's reply while its run works: thinking (posted when the run is queued) | streaming (text so far). null =
     * final. Each update takes a new seq, so live clients fetch it like a new message.
     */
    state: text("state"),
    /** What the bot is doing right now, e.g. "Using workspace: search documents…"; cleared when the reply is final. */
    activity: text("activity"),
    /**
     * Workspace documents attached to a person's message (the + in a bot conversation), or a bot's computer card
     * (progress, an approval or needs-you card, the result with recording and files: apps/web/lib/server/computer-chat.ts).
     */
    attachments: jsonb("attachments").$type<RoomAttachment[]>(),
    /** "voice" for a turn of a voice call (spoken by the person, or an answer read aloud); null for typed. */
    via: text("via"),
    /** The voice call this turn belongs to (bot_calls); the bot page shows a call's turns together as a call card. */
    callId: text("call_id"),
    /** The checker model's review of a bot's final reply (issues shown under it); null = not checked. */
    check: jsonb("check").$type<{ model: string; status: "ok" | "issues" | "failed"; issues: string[] } | null>(),
    /** Reply in thread: the id of the message this one answers (the thread's first message, in the same room). */
    replyTo: text("reply_to"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    foreignKey({ columns: [t.tenantId, t.roomId], foreignColumns: [rooms.tenantId, rooms.id] }).onDelete("cascade"),
    index("room_messages_room_idx").on(t.tenantId, t.roomId, t.seq),
    // Search across messages (/api/search): full-text, language-neutral so names and numbers match as written.
    index("room_messages_body_idx").using("gin", t.bodyIdx),
  ],
);

/**
 * A voice call with a bot inside a person's direct conversation: its turns are room messages with this call_id. When it
 * ends the bot writes a follow-up message whose first line names the call (title). No audio is kept.
 */
export const botCalls = pgTable(
  "bot_calls",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    roomId: text("room_id").notNull(),
    botId: text("bot_id").notNull(),
    userId: text("user_id").notNull(),
    title: text("title"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    seconds: integer("seconds"),
    turns: integer("turns").notNull().default(0),
    /** up | down: the person's thumbs on the call. */
    feedback: text("feedback"),
    /** The run writing the follow-up message (its "Title:" line becomes the title). */
    followupRunId: text("followup_run_id"),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    foreignKey({ columns: [t.tenantId, t.roomId], foreignColumns: [rooms.tenantId, rooms.id] }).onDelete("cascade"),
    index("bot_calls_room_idx").on(t.tenantId, t.roomId, t.startedAt),
    index("bot_calls_followup_idx").on(t.tenantId, t.followupRunId),
  ],
);

/**
 * A small job queue on Postgres (runs, resumes after approvals, scribe processing). The worker claims
 * jobs across tenants only through the claim_bot_job() function (functions.sql); everything a job then
 * touches runs inside withTenant(job.tenant_id).
 */
export const botJobs = pgTable(
  "bot_jobs",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    /** run | resume | scribe */
    kind: text("kind").notNull(),
    refId: text("ref_id").notNull(),
    /** queued | running | done | failed */
    status: text("status").notNull().default("queued"),
    runAt: ts("run_at").defaultNow().notNull(),
    attempts: integer("attempts").notNull().default(0),
    lockedAt: ts("locked_at"),
    error: text("error"),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] }), index("bot_jobs_queue_idx").on(t.status, t.runAt)],
);

export interface SoapNote {
  subjective: string;
  objective: string;
  assessment: string;
  plan: string;
}

export interface NoteSectionRow {
  title: string;
  body: string;
}

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
}

export const scribeNotes = pgTable(
  "scribe_notes",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    createdBy: text("created_by").notNull(),
    title: text("title").notNull(),
    /** record | upload */
    source: text("source").notNull(),
    /** The clinician ticked that the patient agreed; recorded in the activity log too. */
    consentAt: ts("consent_at").notNull(),
    filename: text("filename").notNull(),
    mime: text("mime").notNull(),
    audioKey: text("audio_key"),
    sizeBytes: integer("size_bytes").notNull(),
    durationS: numeric("duration_s", { precision: 10, scale: 2, mode: "number" }),
    /** transcribing | drafting | review | approved | failed */
    status: text("status").notNull().default("transcribing"),
    /** How far transcription is, 0-100, for long recordings (transcribed in 10-minute windows); null = not started. */
    progress: integer("progress"),
    error: text("error"),
    transcript: sealedText("transcript", "scribe_notes.transcript"),
    sttModel: text("stt_model"),
    /** Clinical notes written before templates: the SOAP sections. New notes use `sections`. */
    note: sealedJson<SoapNote>("note", "scribe_notes.note"),
    /** Template the note was drafted with: a built-in id (meeting, clinical, ...) or "custom:<id>". */
    template: text("template").notNull().default("clinical"),
    /** The note, one entry per heading of its template. */
    sections: sealedJson<NoteSectionRow[]>("sections", "scribe_notes.sections"),
    /** Timed transcript sentences from speech-to-text (verbose_json), for click-to-play review. */
    segments: sealedJson<TranscriptSegment[]>("segments", "scribe_notes.segments"),
    /** "I checked this note": required before approving and exporting. */
    checkedBy: text("checked_by"),
    checkedAt: ts("checked_at"),
    noteModel: text("note_model"),
    /** Lines the model or the checks want a clinician to look at, e.g. a dose heard once. */
    flags: jsonb("flags").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    approvedBy: text("approved_by"),
    approvedAt: ts("approved_at"),
    /** Audio is deleted after 7 days (or at once on request). */
    audioDeleteAt: ts("audio_delete_at"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] }), index("scribe_notes_time_idx").on(t.tenantId, t.createdAt)],
);

/**
 * A big file arriving in parts (chunked, resumable upload): each part is a separate request well under the reverse
 * proxy's body limit (nginx client_max_body_size 50m on our servers), stored under the tenant's storage prefix, and
 * joined when the browser says it is complete. Used by Scribe (recordings and videos up to 500 MB).
 */
export const uploads = pgTable(
  "uploads",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    createdBy: text("created_by").notNull(),
    /** scribe */
    kind: text("kind").notNull(),
    filename: text("filename").notNull(),
    mime: text("mime").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    partBytes: integer("part_bytes").notNull(),
    partsTotal: integer("parts_total").notNull(),
    /** Part numbers received so far (0-based); a browser resumes by sending the missing ones. */
    partsDone: jsonb("parts_done").$type<number[]>().notNull().default(sql`'[]'::jsonb`),
    /** What the finished file becomes, e.g. a scribe note's title, source and consent. */
    meta: jsonb("meta").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    /** open | complete | aborted */
    status: text("status").notNull().default("open"),
    /** What it became (a scribe note id). */
    resultId: text("result_id"),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] }), index("uploads_user_idx").on(t.tenantId, t.createdBy)],
);

export const BOT_TENANT_TABLES = [
  "bots",
  "team_handoffs",
  "bot_runs",
  "bot_steps",
  "bot_approvals",
  "routines",
  "rooms",
  "bot_calls",
  "room_messages",
  "bot_jobs",
  "scribe_notes",
  "uploads",
  "scribe_templates",
  "trigger_events",
  "bot_addresses",
  "bot_mail",
  "chat_connections",
  "chat_links",
  "chat_events",
  "chat_identities",
  "chat_link_codes",
  "approval_rules",
] as const;

/** A workspace's own Scribe note template (an admin adds a name and instructions); everyone in it may pick it. */
export const scribeTemplates = pgTable(
  "scribe_templates",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    name: text("name").notNull(),
    instructions: text("instructions").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] })],
);

/**
 * A bot's own email address (Bots › Bot email). Unique across the install: incoming mail is routed by it through
 * bot_address_lookup() before any tenant is known.
 */
export const botAddresses = pgTable(
  "bot_addresses",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    botId: text("bot_id").notNull(),
    /** Lower case, e.g. clerk.acme@bots.inferazo.com */
    address: text("address").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    /** The part before @ an admin chose ("tessa"); null = made from the bot's name. Kept when the domain changes. */
    localPart: text("local_part"),
    /** Emails this bot may send in 24 hours (its own cap, beside the bot's general send cap). */
    dailyCap: integer("daily_cap").notNull().default(40),
    /** Emails to one recipient in 24 hours. */
    perRecipientCap: integer("per_recipient_cap").notNull().default(3),
    /** ask: a person approves every email to someone this bot has not written to before | mode: the approval mode decides. */
    newRecipients: text("new_recipients").notNull().default("ask"),
    /** Sending stopped because too much mail bounced or was reported as spam; an admin resumes it. */
    pausedAt: ts("paused_at"),
    pausedReason: text("paused_reason"),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    unique("bot_addresses_address_unique").on(t.address),
    unique().on(t.tenantId, t.botId),
    foreignKey({ columns: [t.tenantId, t.botId], foreignColumns: [bots.tenantId, bots.id] }).onDelete("cascade"),
  ],
);

/** Mail to and from bot addresses: what came in, what went out (or waits for approval), and why some was refused. */
export const botMail = pgTable(
  "bot_mail",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    botId: text("bot_id").notNull(),
    /** in | out */
    direction: text("direction").notNull(),
    /**
     * in: received | answered | handled | refused | bounce | complaint.
     * out: waiting_approval | sent | rejected | failed | blocked
     */
    status: text("status").notNull(),
    /** Why mail was refused or not sent, in plain words. */
    reason: text("reason"),
    fromAddr: text("from_addr").notNull(),
    toAddr: text("to_addr").notNull(),
    subject: sealedText("subject", "bot_mail.subject").notNull().default(""),
    /** The text (up to 20,000 characters). */
    body: sealedText("body", "bot_mail.body").notNull().default(""),
    messageId: text("message_id"),
    inReplyTo: text("in_reply_to"),
    /** [{name, size, documentId?}] */
    attachments: jsonb("attachments")
      .$type<{ name: string; size: number; documentId?: string | null }[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** resend | imap | smtp | bot */
    source: text("source").notNull(),
    runId: text("run_id"),
    approvalId: text("approval_id"),
    /** out: the incoming mail it answers. */
    replyToMailId: text("reply_to_mail_id"),
    /** The conversation this message belongs to (the id of its first message), for the bot's Inbox. */
    threadId: text("thread_id"),
    /** Every recipient of an outgoing email (To and Cc), lower case. */
    recipients: jsonb("recipients").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    /** Warnings about an incoming email, e.g. [{kind: "instructions", detail}] for text aimed at AI assistants. */
    flags: jsonb("flags").$type<{ kind: string; detail: string }[]>().notNull().default(sql`'[]'::jsonb`),
    /** Where the bot or a person filed it: null = the inbox; done | archive | spam | a short label. */
    folder: text("folder"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    foreignKey({ columns: [t.tenantId, t.botId], foreignColumns: [bots.tenantId, bots.id] }).onDelete("cascade"),
    index("bot_mail_bot_idx").on(t.tenantId, t.botId, t.createdAt),
    index("bot_mail_thread_idx").on(t.tenantId, t.botId, t.threadId),
    index("bot_mail_message_idx").on(t.tenantId, t.botId, t.messageId),
    index("bot_mail_run_idx").on(t.tenantId, t.runId),
  ],
);

/**
 * A workspace's Microsoft Teams or Slack app (docs/automation.md). Secrets (Slack bot token, signing secret and
 * app-level token; the Teams app password) are sealed in secret_enc, bound to the tenant and this row.
 */
export const chatConnections = pgTable(
  "chat_connections",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    /** teams | slack | whatsapp | telegram | github */
    provider: text("provider").notNull(),
    name: text("name").notNull(),
    /**
     * teams: {appId, msTenantId?}; slack: {teamId?, botUserId?, socketMode?}. Both: {approvers: external user ids
     * allowed to press Approve/Reject, defaultBotId: the bot that answers DMs and unmapped mentions}.
     */
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    secretEnc: text("secret_enc"),
    enabled: boolean("enabled").notNull().default(true),
    createdBy: text("created_by"),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] }), unique("chat_connections_id_unique").on(t.id)],
);

/** A Teams or Slack channel mapped to a room: mentions there are answered by the room's bot, in-thread. */
export const chatLinks = pgTable(
  "chat_links",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    connectionId: text("connection_id").notNull(),
    /** Slack channel id (C…) or Teams channel id (19:…@thread.tacv2). */
    externalChannel: text("external_channel").notNull(),
    label: text("label").notNull().default(""),
    roomId: text("room_id").notNull(),
    /** The bot that answers here; empty = the connection's default bot. */
    botId: text("bot_id"),
    /**
     * GitHub repositories: {events: ["mention","issue_opened","labeled"], labels: ["ask-bot"], replies: "ask" | "post"}
     * (packages/bots/src/github.ts). Empty for Slack and Teams channels.
     */
    settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    foreignKey({
      columns: [t.tenantId, t.connectionId],
      foreignColumns: [chatConnections.tenantId, chatConnections.id],
    }).onDelete("cascade"),
    unique("chat_links_channel_unique").on(t.tenantId, t.connectionId, t.externalChannel),
  ],
);

/**
 * Who someone in a chat app is in Inferazo: a Slack user, a Teams (Entra) user, a GitHub account, a WhatsApp number or a
 * Telegram user, mapped to one workspace member. Runs they start are that member's (createdBy), and they approve as
 * that member. Unknown people are refused on connections that answer members only (chat.ts).
 */
export const chatIdentities = pgTable(
  "chat_identities",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    connectionId: text("connection_id").notNull(),
    /** Slack user id, Entra object id, GitHub numeric user id, phone number or Telegram user id. */
    externalUser: text("external_user").notNull(),
    /** What the chat app calls them (Slack name, GitHub login), for the admin's list. */
    externalLabel: text("external_label").notNull().default(""),
    userId: text("user_id").notNull(),
    /** admin (an admin linked them) | self (they opened a one-time link while signed in) */
    source: text("source").notNull(),
    createdBy: text("created_by"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    foreignKey({
      columns: [t.tenantId, t.connectionId],
      foreignColumns: [chatConnections.tenantId, chatConnections.id],
    }).onDelete("cascade"),
    unique("chat_identities_user_unique").on(t.tenantId, t.connectionId, t.externalUser),
    index("chat_identities_member_idx").on(t.tenantId, t.userId),
  ],
);

/** A one-time "link your account" address sent privately to someone the chat app does not know yet (15 minutes). */
export const chatLinkCodes = pgTable(
  "chat_link_codes",
  {
    tenantId: tenantId(),
    /** SHA-256 of the code in the link; the code itself is never stored. */
    codeHash: text("code_hash").notNull(),
    connectionId: text("connection_id").notNull(),
    externalUser: text("external_user").notNull(),
    externalLabel: text("external_label").notNull().default(""),
    /** The member who opened the link while signed in; the number they were shown is pin_hash (SHA-256). */
    userId: text("user_id"),
    pinHash: text("pin_hash"),
    pinTries: integer("pin_tries").notNull().default(0),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.codeHash] }),
    foreignKey({
      columns: [t.tenantId, t.connectionId],
      foreignColumns: [chatConnections.tenantId, chatConnections.id],
    }).onDelete("cascade"),
  ],
);

/** Each message, mention or button press received from Teams or Slack, and the run it started. */
export const chatEvents = pgTable(
  "chat_events",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    connectionId: text("connection_id").notNull(),
    /** Slack event_id or Teams activity id: the same delivery twice starts nothing. */
    eventKey: text("event_key").notNull(),
    /** started | waiting_approval | answered | failed | refused */
    status: text("status").notNull(),
    reason: text("reason"),
    externalChannel: text("external_channel").notNull().default(""),
    externalUser: text("external_user").notNull().default(""),
    /** Where the answer goes: slack {channel, threadTs}; teams {serviceUrl, conversationId, activityId}. */
    thread: jsonb("thread").$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
    text: text("text").notNull().default(""),
    runId: text("run_id"),
    /** Approvals already shown as buttons in the thread. */
    carded: jsonb("carded").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    foreignKey({
      columns: [t.tenantId, t.connectionId],
      foreignColumns: [chatConnections.tenantId, chatConnections.id],
    }).onDelete("cascade"),
    unique("chat_events_key_unique").on(t.tenantId, t.connectionId, t.eventKey),
    index("chat_events_run_idx").on(t.tenantId, t.runId),
  ],
);

/**
 * One piece of work a coordinator bot handed to another bot (team.delegate): the child run does it, its answer comes
 * back to the coordinator's run when it calls team.wait. depth 1 = handed by a run nobody handed work to. Rows hang
 * off the coordinator's run, so they follow its space (rls.sql space_parent).
 */
export const teamHandoffs = pgTable(
  "team_handoffs",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    parentRunId: text("parent_run_id").notNull(),
    childRunId: text("child_run_id").notNull(),
    fromBotId: text("from_bot_id").notNull(),
    toBotId: text("to_bot_id").notNull(),
    instruction: text("instruction").notNull(),
    /** delegate: a coordinator's team.delegate | ask: any bot's bots.ask (one bot asking another, Grok Bot style). */
    kind: text("kind").notNull().default("delegate"),
    depth: integer("depth").notNull().default(1),
    /** pending | done | failed */
    status: text("status").notNull().default("pending"),
    result: text("result"),
    /** The team.wait call that collects it (its answer is filled in when the coordinator resumes). */
    waitCallId: text("wait_call_id"),
    collected: boolean("collected").notNull().default(false),
    createdAt: createdAt(),
    finishedAt: ts("finished_at"),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    foreignKey({ columns: [t.tenantId, t.parentRunId], foreignColumns: [botRuns.tenantId, botRuns.id] }).onDelete(
      "cascade",
    ),
    index("team_handoffs_parent_idx").on(t.tenantId, t.parentRunId),
    index("team_handoffs_child_idx").on(t.tenantId, t.childRunId),
  ],
);
