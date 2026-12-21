/**
 * Ask → Create (docs/create.md): carousels, videos, clips and captions people (and bots) make. Same rules as
 * app-schema.ts: tenant_id on every row, (tenant_id, id) primary keys, RLS from rls.sql. Files live in tenant storage
 * (tenants/<id>/create/...), not here.
 */
import { sql } from "drizzle-orm";
import {
  bigint,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { organization } from "./auth-schema";

const tenantId = () =>
  text("tenant_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });
const createdAt = () => timestamp("created_at", { withTimezone: true }).defaultNow().notNull();
const ts = (name: string) => timestamp(name, { withTimezone: true });

/** What a creation was given: an upload, a Library picture/clip/sound or a workspace document, as "in1", "in2"... */
export interface CreationInput {
  id: string;
  /** asset = uploaded for Create; media = a Library picture or clip; voice = a Library sound; document = text. */
  source: "asset" | "media" | "voice" | "document" | "generated";
  ref: string;
  kind: "image" | "video" | "audio" | "text";
  name: string;
}

/** A finished file of a version, in tenant storage. */
export interface CreationFile {
  name: string;
  key: string;
  mime: string;
  bytes: number;
  role: string;
  width?: number;
  height?: number;
  seconds?: number;
  title?: string;
}

/** One thing being made: its template, what it was given, its versions and its share link. */
export const creations = pgTable(
  "creations",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    template: text("template").notNull(),
    /** carousel | video | clips | captions */
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    /** The version shown (the newest ready one unless a person restored an older one). */
    currentVersion: integer("current_version").notNull().default(0),
    inputs: jsonb("inputs").$type<CreationInput[]>().notNull().default(sql`'[]'::jsonb`),
    /** Options chosen on the card: size, style, platform, captions, narration, voice, sound. */
    options: jsonb("options").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    /** app | bot | api */
    origin: text("origin").notNull().default("app"),
    botId: text("bot_id"),
    /** A secret for the read-only share link (/share/create/<token>); null = not shared. */
    shareToken: text("share_token"),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    index("creations_time_idx").on(t.tenantId, t.updatedAt),
    uniqueIndex("creations_share_idx").on(t.shareToken),
  ],
);

/** One draft or change: what was asked, the checked spec, the render and its files. */
export const creationVersions = pgTable(
  "creation_versions",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    creationId: text("creation_id").notNull(),
    n: integer("n").notNull(),
    ask: text("ask").notNull(),
    spec: jsonb("spec").$type<Record<string, unknown> | null>(),
    /** queued | drafting | rendering | ready | failed */
    status: text("status").notNull().default("queued"),
    /** What it is doing now, in plain words ("Writing the slides", "Rendering slide 3 of 7"). */
    stage: text("stage"),
    error: text("error"),
    files: jsonb("files").$type<CreationFile[]>().notNull().default(sql`'[]'::jsonb`),
    model: text("model"),
    costUsd: numeric("cost_usd", { precision: 12, scale: 6 }).notNull().default("0"),
    tookS: real("took_s"),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
    lockedAt: ts("locked_at"),
    finishedAt: ts("finished_at"),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    index("creation_versions_of_idx").on(t.tenantId, t.creationId, t.n),
    index("creation_versions_queue_idx").on(t.status, t.createdAt),
  ],
);

/** Files uploaded to use in Create (pictures, videos, recordings, sounds). */
export const createAssets = pgTable(
  "create_assets",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    /** image | video | audio */
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    mime: text("mime").notNull(),
    bytes: bigint("bytes", { mode: "number" }).notNull(),
    storageKey: text("storage_key").notNull(),
    /** width/height of pictures; seconds and the transcript's word timings once a recording was transcribed. */
    meta: jsonb("meta").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] }), index("create_assets_time_idx").on(t.tenantId, t.createdAt)],
);

export type Creation = typeof creations.$inferSelect;
export type CreationVersion = typeof creationVersions.$inferSelect;
export type CreateAsset = typeof createAssets.$inferSelect;

/** Tenant tables of Ask → Create (RLS in rls.sql). */
export const CREATE_TENANT_TABLES = ["creations", "creation_versions", "create_assets"] as const;
