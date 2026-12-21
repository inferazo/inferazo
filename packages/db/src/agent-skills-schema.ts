/**
 * Skills (Anthropic Agent Skills format: a folder with SKILL.md plus optional files) and which bot uses which.
 * Built-in skills live in code (packages/bots/src/skills-builtin.ts) and are not stored here; a row here is a skill
 * the workspace added: an admin's workspace skill, a person's own skill, one bot's skill, or one a pack installed.
 * Same rules as app-schema.ts: tenant_id on every row, (tenant_id, id) primary keys, RLS from rls.sql.
 */
import { sql } from "drizzle-orm";
import { boolean, foreignKey, index, jsonb, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { organization } from "./auth-schema";
import { bots } from "./bots-schema";

const tenantId = () =>
  text("tenant_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });

/** workspace (admins manage, every bot may use) | personal (one person's) | bot (one bot's own) | pack | library */
export type SkillScope = "workspace" | "personal" | "bot" | "pack" | "library";

/** A file of the skill folder other than SKILL.md. Text and small binaries, base64. */
export interface SkillFile {
  path: string;
  size: number;
  b64: string;
}

export interface SkillOrigin {
  /** manual | chat | upload | github | claude_code | pack | library */
  kind: string;
  url?: string;
  ref?: string;
  /** The item or pack it came from. */
  itemId?: string;
}

export interface SkillScan {
  /** Script files (they only ever run inside the bot sandbox). */
  scripts: string[];
  /** Things a person should read before switching it on, in plain words. */
  warnings: string[];
}

export const skills = pgTable(
  "skills",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    scope: text("scope").$type<SkillScope>().notNull(),
    /** personal: the person it belongs to. */
    ownerUserId: text("owner_user_id"),
    /** bot: the bot it belongs to. */
    botId: text("bot_id"),
    /** pack / library: what installed it (removed with it). */
    packId: text("pack_id"),
    /** SKILL.md front matter name: lowercase letters, digits and hyphens. */
    name: text("name").notNull(),
    description: text("description").notNull(),
    /** The whole SKILL.md (front matter and instructions). */
    body: text("body").notNull(),
    files: jsonb("files").$type<SkillFile[]>().notNull().default(sql`'[]'::jsonb`),
    /** active | draft (drafted in a chat, waiting for a person to accept) */
    status: text("status").notNull().default("active"),
    origin: jsonb("origin").$type<SkillOrigin>().notNull().default(sql`'{"kind":"manual"}'::jsonb`),
    scan: jsonb("scan").$type<SkillScan>().notNull().default(sql`'{"scripts":[],"warnings":[]}'::jsonb`),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    index("skills_scope_idx").on(t.tenantId, t.scope),
    // A bot's own skills go with it.
    foreignKey({ columns: [t.tenantId, t.botId], foreignColumns: [bots.tenantId, bots.id] }).onDelete("cascade"),
  ],
);

/**
 * A bot's switch for one skill. skill_key is "builtin:<name>", "taught:<bot_skills.id>" or a skills.id. No row = the default for the skill's
 * scope: built-in, workspace, pack, library and the bot's own skills are on; a person's own skill is off.
 */
export const botSkillSwitches = pgTable(
  "bot_skill_switches",
  {
    tenantId: tenantId(),
    botId: text("bot_id").notNull(),
    skillKey: text("skill_key").notNull(),
    enabled: boolean("enabled").notNull(),
    updatedBy: text("updated_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.botId, t.skillKey] }),
    foreignKey({ columns: [t.tenantId, t.botId], foreignColumns: [bots.tenantId, bots.id] }).onDelete("cascade"),
  ],
);

/** Tables above that hold tenant rows (RLS in rls.sql; checked by tests/integration/rls.test.ts). */
export const AGENT_SKILLS_TENANT_TABLES = ["skills", "bot_skill_switches"] as const;
