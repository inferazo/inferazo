/**
 * Bot skills and site playbooks. Same rules as app-schema.ts: tenant_id on every row, (tenant_id, id) primary keys,
 * RLS from rls.sql.
 *
 * A skill is a SKILL.md (the open Agent Skills format: YAML front matter with name and description, then Markdown
 * instructions). A playbook is a skill tied to sites (domains) with a start address, allowed actions, stop
 * conditions and a check script that the scheduler runs weekly, read-only, in a throwaway desktop.
 * skill_md is the source of truth; the other columns are read from its front matter when it is saved (so the list,
 * the domain lookup and the scheduler need no Markdown parsing) - packages/desk/src/playbooks.ts.
 */
import { index, jsonb, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { organization } from "./auth-schema";

const tenantId = () =>
  text("tenant_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });
const createdAt = () => timestamp("created_at", { withTimezone: true }).defaultNow().notNull();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).defaultNow().notNull();

export interface SkillCheckResult {
  ok: boolean;
  at: string;
  /** Step number that failed (1-based) and why, in plain words. */
  failedAt?: number;
  reason?: string;
  steps: { step: string; ok: boolean; note?: string }[];
  seconds?: number;
}

export const botSkills = pgTable(
  "bot_skills",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    /** The bot it belongs to, or null for every bot in the workspace (pack playbooks, admin playbooks). */
    botId: text("bot_id"),
    /** The SKILL.md name (lowercase letters, digits and hyphens). */
    name: text("name").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    /** "skill" (a taught task) | "playbook" (tied to sites). */
    kind: text("kind").notNull().default("skill"),
    domains: jsonb("domains").$type<string[]>().notNull().default([]),
    startUrl: text("start_url"),
    skillMd: text("skill_md").notNull(),
    /** "read_only" (default for playbooks) | "approve_sends" (sending steps still wait for a person). */
    allowed: text("allowed").notNull().default("read_only"),
    /** "draft" | "verified" | "broken" */
    status: text("status").notNull().default("draft"),
    /** "teach" | "pack" | "admin" */
    source: text("source").notNull().default("admin"),
    packId: text("pack_id"),
    /** The Teach a task session it was made from. */
    sessionId: text("session_id"),
    lastVerifiedAt: timestamp("last_verified_at", { withTimezone: true }),
    lastCheckAt: timestamp("last_check_at", { withTimezone: true }),
    lastCheck: jsonb("last_check").$type<SkillCheckResult | null>(),
    nextCheckAt: timestamp("next_check_at", { withTimezone: true }),
    createdBy: text("created_by"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    index("bot_skills_bot").on(t.tenantId, t.botId),
    index("bot_skills_next_check").on(t.nextCheckAt),
  ],
);

export const SKILL_TENANT_TABLES = ["bot_skills"] as const;
