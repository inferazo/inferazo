/**
 * Ask → Code workspace (docs/code-workspace.md): projects, the agent's tasks, their chat, steps and diffs, and the
 * approvals the agent waits on. Same rules as app-schema.ts: tenant_id on every row, (tenant_id, id) primary keys,
 * RLS from rls.sql. A project's files live on the project's folder of the codespace volume, not here.
 */
import { sql } from "drizzle-orm";
import { foreignKey, index, integer, jsonb, numeric, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { organization } from "./auth-schema";

const tenantId = () =>
  text("tenant_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });
const createdAt = () => timestamp("created_at", { withTimezone: true }).defaultNow().notNull();
const ts = (name: string) => timestamp(name, { withTimezone: true });

/**
 * One project: started from a template, an uploaded zip, or a connected GitHub/GitLab repository. A repository's
 * token is sealed for this project only (sealFor(tenant, "code_project:<id>")) and deleted with it; it is never
 * returned by the API and never enters the sandbox.
 */
export const codeProjects = pgTable(
  "code_projects",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    name: text("name").notNull(),
    /** template | zip | repo */
    source: text("source").notNull(),
    /** static | react-vite | nextjs | fastapi (templates), or what was detected for zip/repo */
    template: text("template"),
    /** creating | connecting | ready | failed */
    status: text("status").notNull().default("creating"),
    error: text("error"),
    /** github | gitlab (repo projects) */
    provider: text("provider"),
    /** owner/repo (GitLab: group/sub/repo) */
    repoFullName: text("repo_full_name"),
    cloneUrl: text("clone_url"),
    apiBase: text("api_base"),
    defaultBranch: text("default_branch"),
    /** The local working branch, always inferazo/<slug>; pushed only when a person creates the pull request. */
    branch: text("branch"),
    /** Sealed {token, refresh?, expiresAt?, kind: "oauth" | "pat"}; null for templates and zips. */
    tokenEnc: text("token_enc"),
    /** The account the token belongs to (login), shown instead of the token. */
    gitLogin: text("git_login"),
    baseSha: text("base_sha"),
    /** How the preview runs: {command, port, stripBase} (templates fill it in; repo projects may edit it). */
    dev: jsonb("dev").$type<{ command: string; port: number; stripBase?: boolean } | null>(),
    /** Hosts a person allowed for this project beyond the standard allow-list (registries are separate). */
    allowedHosts: jsonb("allowed_hosts").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    prUrl: text("pr_url"),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").defaultNow().notNull(),
    lastActiveAt: ts("last_active_at"),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] }), index("code_projects_time_idx").on(t.tenantId, t.updatedAt)],
);

/** One instruction to the agent and everything it did for it. */
export const codeProjectTasks = pgTable(
  "code_project_tasks",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    projectId: text("project_id").notNull(),
    title: text("title").notNull(),
    prompt: text("prompt").notNull(),
    /** running | done | failed | stopped | needs_you */
    status: text("status").notNull().default("running"),
    model: text("model"),
    /** Snapshot commits (in the project's git folder, outside the sandbox) before and after the task. */
    beforeSha: text("before_sha"),
    afterSha: text("after_sha"),
    diff: text("diff"),
    diffStats: jsonb("diff_stats").$type<{ files: number; added: number; removed: number }>(),
    steps: integer("steps").notNull().default(0),
    modelCalls: integer("model_calls").notNull().default(0),
    promptTokens: integer("prompt_tokens").notNull().default(0),
    completionTokens: integer("completion_tokens").notNull().default(0),
    costUsd: numeric("cost_usd", { precision: 14, scale: 8, mode: "number" }).notNull().default(0),
    error: text("error"),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
    finishedAt: ts("finished_at"),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    foreignKey({
      columns: [t.tenantId, t.projectId],
      foreignColumns: [codeProjects.tenantId, codeProjects.id],
    }).onDelete("cascade"),
    index("code_project_tasks_idx").on(t.tenantId, t.projectId, t.createdAt),
  ],
);

/** The project chat: people's messages, the agent's replies, and notes from the server. */
export const codeProjectMessages = pgTable(
  "code_project_messages",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    projectId: text("project_id").notNull(),
    taskId: text("task_id"),
    /** user | agent | system */
    role: text("role").notNull(),
    author: text("author"),
    content: text("content").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    foreignKey({
      columns: [t.tenantId, t.projectId],
      foreignColumns: [codeProjects.tenantId, codeProjects.id],
    }).onDelete("cascade"),
    index("code_project_messages_idx").on(t.tenantId, t.projectId, t.createdAt),
  ],
);

/** One tool call of the agent ("edited src/App.tsx", "ran npm test") with its trimmed input and output. */
export const codeProjectSteps = pgTable(
  "code_project_steps",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    projectId: text("project_id").notNull(),
    taskId: text("task_id").notNull(),
    seq: integer("seq").notNull(),
    tool: text("tool").notNull(),
    summary: text("summary").notNull(),
    /** File path for read/edit/write steps (relative to the project). */
    path: text("path"),
    input: text("input"),
    output: text("output"),
    failed: integer("failed").notNull().default(0),
    startedAt: createdAt(),
    endedAt: ts("ended_at"),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    foreignKey({
      columns: [t.tenantId, t.taskId],
      foreignColumns: [codeProjectTasks.tenantId, codeProjectTasks.id],
    }).onDelete("cascade"),
    index("code_project_steps_idx").on(t.tenantId, t.taskId, t.seq),
  ],
);

/**
 * What the agent waits on a person for: package (install a dependency the template did not have), network (a host
 * beyond the allow-list), delete (more files than the limit; the server restored them until approved), pr (create
 * the pull request; title and body as the person left them).
 */
export const codeProjectApprovals = pgTable(
  "code_project_approvals",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    projectId: text("project_id").notNull(),
    taskId: text("task_id"),
    kind: text("kind").notNull(),
    detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    /** pending | approved | declined | done | failed */
    status: text("status").notNull().default("pending"),
    decidedBy: text("decided_by"),
    decidedAt: ts("decided_at"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    foreignKey({
      columns: [t.tenantId, t.projectId],
      foreignColumns: [codeProjects.tenantId, codeProjects.id],
    }).onDelete("cascade"),
    index("code_project_approvals_idx").on(t.tenantId, t.status, t.createdAt),
  ],
);

export const CODESPACE_TENANT_TABLES = [
  "code_projects",
  "code_project_tasks",
  "code_project_messages",
  "code_project_steps",
  "code_project_approvals",
] as const;
