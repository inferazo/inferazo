import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "@inferazo/core";
import {
  codeProjectApprovals,
  codeProjectMessages,
  codeProjectSteps,
  codeProjects,
  codeProjectTasks,
  logActivity,
  type Tx,
  withTenant,
} from "@inferazo/db";
import { terminalEvent } from "@inferazo/terminal";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { codeWorkspaceNotice } from "../../privacy";
import { codeConfig, resolveCodeTarget } from "../coding/service";
import type { TenantContext } from "../context";
import { sealFor, unsealFor } from "../features";
import { HttpError } from "../http";
import { db } from "../services";
import { assertTrialActive, getSettings } from "../tenants";
import { normaliseHost } from "./egress";
import {
  cloneUrl,
  type Forge,
  ForgeError,
  type ForgeToken,
  freshToken,
  getRepo,
  listRepos,
  openPullRequest,
  type RepoChoice,
  whoAmI,
} from "./forge";
import { previewBase } from "./preview";
import { bus, getRunning, type Running, refFor, startWorkspace, stopWorkspace, touch, workspace } from "./runtime";
import {
  accept,
  changes,
  cloneInto,
  commitAll,
  initRepo,
  openTree,
  projectDirs,
  pushBranch,
  restore,
  safeRel,
  stats,
} from "./snapshots";
import { type DevConfig, detect, isTemplate, TEMPLATES, type TemplateKey } from "./templates";
import { writeEntries, ZipError, zipEntries } from "./zip";

/**
 * Ask → Code workspace (docs/code-workspace.md): projects (template, zip, GitHub/GitLab repository), the sandbox each
 * one runs in, its files, the Changes tab, approvals and the pull request. The agent's tasks are in agent.ts.
 * Every query filters by tenant and runs under RLS; another workspace's ids are 404. Every action is in the
 * Activity log. Tokens are sealed per project, used only by this process, and never returned or logged.
 */
export type Project = typeof codeProjects.$inferSelect;

export function workspaceRunsHere(env: Record<string, string | undefined> = process.env): boolean {
  if (env.CODE_WORKSPACE === "0") return false;
  if (loadConfig().mode !== "saas") return true;
  return env.CODE_WORKSPACE_IN_SAAS === "1";
}

export function assertWorkspace(): void {
  if (!workspaceRunsHere())
    throw new HttpError(403, "The code workspace is not switched on for this server.", "workspace_off");
}

const isAdmin = (ctx: TenantContext) => ctx.role === "owner" || ctx.role === "admin";
const ID = /^[A-Za-z0-9-]{8,64}$/;
export const deleteLimit = () => Number(process.env.CODE_WS_DELETE_LIMIT ?? 10);

export function publicProject(p: Project) {
  const { tokenEnc, ...rest } = p;
  return { ...rest, hasToken: !!tokenEnc, readOnly: p.source === "repo" && !tokenEnc };
}

export async function projectOf(tx: Tx, ctx: TenantContext, id: string): Promise<Project> {
  if (!ID.test(id)) throw new HttpError(404, "Not found");
  const [p] = await tx
    .select()
    .from(codeProjects)
    .where(and(eq(codeProjects.tenantId, ctx.tenantId), eq(codeProjects.id, id)));
  if (!p || (!isAdmin(ctx) && p.createdBy !== ctx.userId)) throw new HttpError(404, "Not found");
  return p;
}

export async function audit(
  tx: Tx,
  ctx: TenantContext,
  action: string,
  targetId: string,
  detail: Record<string, unknown> = {},
) {
  await logActivity(tx, {
    tenantId: ctx.tenantId,
    actorId: ctx.userId,
    actorEmail: ctx.email,
    action,
    targetType: "code_project",
    targetId,
    detail,
  });
}

export async function addMessage(
  tx: Tx,
  tenantId: string,
  projectId: string,
  role: "user" | "agent" | "system",
  content: string,
  o: { taskId?: string | null; author?: string | null } = {},
) {
  const id = randomUUID();
  await tx.insert(codeProjectMessages).values({
    id,
    tenantId,
    projectId,
    taskId: o.taskId ?? null,
    role,
    author: o.author ?? null,
    content: content.slice(0, 20000),
  });
  bus.emit(projectId, {
    type: "message",
    id,
    role,
    content: content.slice(0, 20000),
    taskId: o.taskId ?? null,
    author: o.author ?? null,
  });
  return id;
}

function tokenOf(p: Project): ForgeToken | null {
  return p.tokenEnc ? unsealFor<ForgeToken>(p.tenantId, `code_project:${p.id}`, p.tokenEnc) : null;
}

async function usableToken(p: Project): Promise<string | null> {
  const t = tokenOf(p);
  if (!t || !p.provider) return null;
  return freshToken(p.provider as Forge, t, async (n) => {
    await withTenant(db(), p.tenantId, (tx) =>
      tx
        .update(codeProjects)
        .set({ tokenEnc: sealFor(p.tenantId, `code_project:${p.id}`, n) })
        .where(and(eq(codeProjects.tenantId, p.tenantId), eq(codeProjects.id, p.id))),
    );
  });
}

function cleanName(v: unknown, fallback: string): string {
  const s = Array.from(String(v ?? ""))
    .filter((c) => c.charCodeAt(0) > 31)
    .join("")
    .trim()
    .slice(0, 80);
  return s || fallback;
}

function slug(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "work"
  );
}

// ------------------------------------------------------------------------------------------------ settings

export async function workspaceInfo(ctx: TenantContext) {
  const cfg = loadConfig();
  const target = await withTenant(db(), ctx.tenantId, async (tx) =>
    resolveCodeTarget(tx, ctx.tenantId, await codeConfig(tx, ctx.tenantId)).catch(() => null),
  );
  const notice = codeWorkspaceNotice(cfg.mode, {
    model: target?.model,
    cloud: cfg.mode === "onprem" && !!target?.openrouter,
  });
  return {
    enabled: workspaceRunsHere(),
    mode: cfg.mode,
    model: target?.model ?? null,
    notice,
    templates: Object.values(TEMPLATES).map((t) => ({ key: t.key, name: t.name, blurb: t.blurb })),
    oauth: {
      github: !!process.env.CODE_GITHUB_CLIENT_ID && !!process.env.CODE_GITHUB_CLIENT_SECRET,
      gitlab: !!process.env.CODE_GITLAB_CLIENT_ID && !!process.env.CODE_GITLAB_CLIENT_SECRET,
    },
    zipLimitMb: Number(process.env.CODE_WS_ZIP_MB ?? 20),
    terminal: cfg.mode === "onprem" ? "shell" : "log",
    idleMinutes: Number(process.env.CODE_WS_IDLE_MINUTES ?? 15),
    deleteLimit: deleteLimit(),
  };
}

// ------------------------------------------------------------------------------------------------ projects

export async function listProjects(ctx: TenantContext) {
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(codeProjects)
      .where(
        isAdmin(ctx)
          ? eq(codeProjects.tenantId, ctx.tenantId)
          : and(eq(codeProjects.tenantId, ctx.tenantId), eq(codeProjects.createdBy, ctx.userId)),
      )
      .orderBy(desc(codeProjects.updatedAt))
      .limit(200),
  );
  return rows.map((p) => ({ ...publicProject(p), running: !!getRunning(p.id) }));
}

async function insertProject(ctx: TenantContext, v: Partial<Project> & { id: string; name: string; source: string }) {
  await withTenant(db(), ctx.tenantId, async (tx) => {
    assertTrialActive(await getSettings(tx, ctx.tenantId));
    const mine = await tx
      .select({ id: codeProjects.id })
      .from(codeProjects)
      .where(eq(codeProjects.tenantId, ctx.tenantId));
    if (mine.length >= Number(process.env.CODE_WS_MAX_PROJECTS ?? (loadConfig().mode === "saas" ? 10 : 200)))
      throw new HttpError(
        409,
        "This workspace has as many projects as it may keep. Delete one first.",
        "too_many_projects",
      );
    await tx.insert(codeProjects).values({
      tenantId: ctx.tenantId,
      createdBy: ctx.userId,
      status: "creating",
      ...v,
    } as typeof codeProjects.$inferInsert);
  });
}

async function setProject(tenantId: string, id: string, patch: Partial<typeof codeProjects.$inferInsert>) {
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(codeProjects)
      .set({ ...patch, updatedAt: new Date() })
      .where(and(eq(codeProjects.tenantId, tenantId), eq(codeProjects.id, id))),
  );
}

export async function createFromTemplate(ctx: TenantContext, b: Record<string, unknown>) {
  assertWorkspace();
  const key = b.template;
  if (!isTemplate(key)) throw new HttpError(400, `Template must be one of ${Object.keys(TEMPLATES).join(", ")}`);
  const t = TEMPLATES[key];
  const id = randomUUID();
  const name = cleanName(b.name, t.name);
  const dirs = projectDirs(ctx.tenantId, id);
  await insertProject(ctx, { id, name, source: "template", template: key, dev: t.dev, branch: "main" });
  try {
    await mkdir(dirs.work, { recursive: true });
    for (const [rel, content] of Object.entries(t.files)) {
      const abs = path.join(dirs.work, rel);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, content);
    }
    await openTree(dirs.work);
    const sha = await initRepo(dirs, `Start from the ${t.name} template`);
    await withTenant(db(), ctx.tenantId, async (tx) => {
      await tx
        .update(codeProjects)
        .set({ status: "ready", baseSha: sha, updatedAt: new Date() })
        .where(and(eq(codeProjects.tenantId, ctx.tenantId), eq(codeProjects.id, id)));
      await addMessage(tx, ctx.tenantId, id, "system", `New project from the ${t.name} template.`);
      await audit(tx, ctx, "code.project_create", id, { source: "template", template: key });
    });
  } catch (e) {
    await setProject(ctx.tenantId, id, { status: "failed", error: (e as Error).message.slice(0, 400) });
    throw e;
  }
  return { id };
}

export async function createFromZip(ctx: TenantContext, name: string, bytes: Uint8Array) {
  assertWorkspace();
  let entries: Map<string, Uint8Array>;
  try {
    entries = zipEntries(bytes);
  } catch (e) {
    if (e instanceof ZipError) throw new HttpError(400, e.message, "bad_zip");
    throw e;
  }
  const id = randomUUID();
  const dirs = projectDirs(ctx.tenantId, id);
  const text = (p: string) => {
    const b = entries.get(p);
    return b ? Buffer.from(b).toString("utf8") : null;
  };
  const d = detect({ has: (p) => entries.has(p), read: text });
  await insertProject(ctx, {
    id,
    name: cleanName(name, "Uploaded project"),
    source: "zip",
    template: d.template,
    dev: d.dev,
    branch: "main",
  });
  try {
    await mkdir(dirs.work, { recursive: true });
    await writeEntries(dirs.work, entries);
    await openTree(dirs.work);
    const sha = await initRepo(dirs, "Uploaded files");
    await withTenant(db(), ctx.tenantId, async (tx) => {
      await tx
        .update(codeProjects)
        .set({ status: "ready", baseSha: sha, updatedAt: new Date() })
        .where(and(eq(codeProjects.tenantId, ctx.tenantId), eq(codeProjects.id, id)));
      await addMessage(
        tx,
        ctx.tenantId,
        id,
        "system",
        `Uploaded ${entries.size} files.${d.dev ? "" : " No preview command was found; set one under the preview's settings."}`,
      );
      await audit(tx, ctx, "code.project_create", id, { source: "zip", files: entries.size });
    });
  } catch (e) {
    await setProject(ctx.tenantId, id, { status: "failed", error: (e as Error).message.slice(0, 400) });
    throw e;
  }
  return { id };
}

/**
 * Connect a GitHub/GitLab repository. With a token (pasted, or from OAuth): the project waits in "connecting" with
 * the token sealed on it until the person picks one repository. Without a token: a public repository, read-only
 * (no pull request), cloned at once.
 */
export async function connectRepo(
  ctx: TenantContext,
  b: { provider?: unknown; token?: unknown; fullName?: unknown; name?: unknown; acknowledged?: unknown },
  o: { tokenKind?: "pat" | "oauth"; oauthToken?: ForgeToken } = {},
) {
  assertWorkspace();
  const provider = String(b.provider ?? "") as Forge;
  if (provider !== "github" && provider !== "gitlab") throw new HttpError(400, "Provider must be github or gitlab");
  if (loadConfig().mode === "saas" && b.acknowledged !== true && !o.oauthToken)
    throw new HttpError(400, "Read and accept the notice about your code first", "notice_required");
  const pasted = typeof b.token === "string" && b.token.trim() ? b.token.trim() : null;
  if (pasted && (pasted.length > 400 || /\s/.test(pasted))) throw new HttpError(400, "That does not look like a token");
  const tok: ForgeToken | null = o.oauthToken ?? (pasted ? { kind: "pat", token: pasted } : null);
  const id = randomUUID();
  if (!tok) {
    // Public repository, read-only.
    const fullName = String(b.fullName ?? "").trim();
    let repo: RepoChoice;
    try {
      repo = await getRepo(provider, fullName, null);
    } catch (e) {
      throw new HttpError(422, `Could not find a public repository ${fullName.slice(0, 100)}: ${(e as Error).message}`);
    }
    await insertProject(ctx, {
      id,
      name: cleanName(b.name, repo.fullName.split("/").pop() ?? repo.fullName),
      source: "repo",
      provider,
      repoFullName: repo.fullName,
      cloneUrl: cloneUrl(provider, repo.fullName),
      defaultBranch: repo.defaultBranch,
      branch: `inferazo/${slug(repo.fullName.split("/").pop() ?? "work")}-${id.slice(0, 6)}`,
    });
    await withTenant(db(), ctx.tenantId, (tx) =>
      audit(tx, ctx, "code.project_create", id, { source: "repo", provider, repo: repo.fullName, readOnly: true }),
    );
    void cloneProject(ctx, id).catch(() => {});
    return { id, repos: [] as RepoChoice[] };
  }
  let login = "";
  let repos: RepoChoice[];
  try {
    login = await whoAmI(provider, tok.token).catch(() => "");
    repos = (await listRepos(provider, tok.token)).filter((r) => r.canPush);
  } catch (e) {
    throw new HttpError(
      422,
      `${provider === "github" ? "GitHub" : "GitLab"}: ${(e as Error).message}`,
      "token_refused",
    );
  }
  await insertProject(ctx, {
    id,
    name: cleanName(b.name, "Repository"),
    source: "repo",
    status: "connecting",
    provider,
    gitLogin: login || null,
    tokenEnc: sealFor(ctx.tenantId, `code_project:${id}`, tok),
  });
  await withTenant(db(), ctx.tenantId, (tx) =>
    audit(tx, ctx, "code.git_connect", id, { provider, kind: tok.kind, login, repos: repos.length }),
  );
  return { id, repos };
}

export async function repoChoices(ctx: TenantContext, id: string) {
  const p = await withTenant(db(), ctx.tenantId, (tx) => projectOf(tx, ctx, id));
  const token = await usableToken(p);
  if (!token || !p.provider) return [];
  try {
    return (await listRepos(p.provider as Forge, token)).filter((r) => r.canPush);
  } catch (e) {
    throw new HttpError(422, (e as Error).message, "token_refused");
  }
}

export async function pickRepo(ctx: TenantContext, id: string, fullNameRaw: unknown) {
  assertWorkspace();
  const p = await withTenant(db(), ctx.tenantId, (tx) => projectOf(tx, ctx, id));
  if (p.status !== "connecting") throw new HttpError(409, "This project already has its repository");
  const token = await usableToken(p);
  if (!token || !p.provider) throw new HttpError(409, "This project has no token");
  const fullName = String(fullNameRaw ?? "");
  let repo: RepoChoice;
  try {
    repo = await getRepo(p.provider as Forge, fullName, token);
  } catch (e) {
    throw new HttpError(422, (e as Error).message);
  }
  if (!repo.canPush) throw new HttpError(403, "The token cannot push to that repository");
  const short = repo.fullName.split("/").pop() ?? "work";
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx
      .update(codeProjects)
      .set({
        status: "creating",
        name: p.name === "Repository" ? short : p.name,
        repoFullName: repo.fullName,
        cloneUrl: cloneUrl(p.provider as Forge, repo.fullName),
        defaultBranch: repo.defaultBranch,
        branch: `inferazo/${slug(short)}-${id.slice(0, 6)}`,
        updatedAt: new Date(),
      })
      .where(and(eq(codeProjects.tenantId, ctx.tenantId), eq(codeProjects.id, id)));
    await audit(tx, ctx, "code.repo_pick", id, { repo: repo.fullName, private: repo.private });
  });
  void cloneProject(ctx, id).catch(() => {});
  return { id };
}

async function cloneProject(ctx: TenantContext, id: string) {
  const p = await withTenant(db(), ctx.tenantId, (tx) => projectOf(tx, ctx, id));
  const dirs = projectDirs(ctx.tenantId, id);
  try {
    if (!p.cloneUrl || !p.defaultBranch || !p.branch || !p.provider) throw new Error("the repository is not chosen");
    const token = await usableToken(p);
    const sha = await cloneInto(dirs, p.cloneUrl, p.defaultBranch, p.branch, { provider: p.provider as Forge, token });
    const size = await dirSize(dirs.work, Number(process.env.CODE_WS_REPO_MB ?? 300) * 1024 * 1024);
    if (size < 0) throw new Error(`the repository is larger than ${process.env.CODE_WS_REPO_MB ?? 300} MB`);
    await openTree(dirs.work);
    const has = async (rel: string) => !!(await stat(path.join(dirs.work, rel)).catch(() => null));
    const known = new Set<string>();
    for (const f of ["package.json", "requirements.txt", "pyproject.toml", "main.py", "index.html"])
      if (await has(f)) known.add(f);
    const texts = new Map<string, string>();
    for (const f of known) texts.set(f, await readFile(path.join(dirs.work, f), "utf8").catch(() => ""));
    const d = detect({ has: (f) => known.has(f), read: (f) => texts.get(f) ?? null });
    await withTenant(db(), ctx.tenantId, async (tx) => {
      await tx
        .update(codeProjects)
        .set({ status: "ready", baseSha: sha, template: d.template, dev: d.dev, error: null, updatedAt: new Date() })
        .where(and(eq(codeProjects.tenantId, ctx.tenantId), eq(codeProjects.id, id)));
      await addMessage(
        tx,
        ctx.tenantId,
        id,
        "system",
        `Cloned ${p.repoFullName} (${p.defaultBranch}). Work happens on the branch ${p.branch}; nothing is pushed until you create a pull request.${p.tokenEnc ? "" : " This is a public repository connected without a token: read-only, no pull request."}`,
      );
    });
  } catch (e) {
    const msg = (e as Error).message.replace(/(gh[pousr]_|github_pat_|glpat-)[A-Za-z0-9_]+/g, "***").slice(0, 400);
    await setProject(ctx.tenantId, id, { status: "failed", error: `Could not clone: ${msg}` });
    bus.emit(id, { type: "project", status: "failed" });
    return;
  }
  bus.emit(id, { type: "project", status: "ready" });
}

/** Bytes under dir, or -1 once over max. */
async function dirSize(dir: string, max: number): Promise<number> {
  let n = 0;
  const walk = async (d: string): Promise<boolean> => {
    for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!(await walk(p))) return false;
      } else if (e.isFile()) {
        n += (await stat(p).catch(() => ({ size: 0 }))).size;
        if (n > max) return false;
      }
    }
    return true;
  };
  return (await walk(dir)) ? n : -1;
}

export async function renameProject(ctx: TenantContext, id: string, b: Record<string, unknown>) {
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const p = await projectOf(tx, ctx, id);
    const patch: Partial<typeof codeProjects.$inferInsert> = { updatedAt: new Date() };
    if (b.name !== undefined) patch.name = cleanName(b.name, p.name);
    if (b.dev !== undefined) {
      const d = b.dev as Record<string, unknown> | null;
      if (d === null) patch.dev = null;
      else {
        const command = String(d.command ?? "").trim();
        const port = Number(d.port);
        if (!command || command.length > 500 || /[\n\r]/.test(command))
          throw new HttpError(400, "The preview command is one line");
        if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new HttpError(400, "The port is 1024-65535");
        patch.dev = { command, port, stripBase: !!d.stripBase };
      }
    }
    await tx
      .update(codeProjects)
      .set(patch)
      .where(and(eq(codeProjects.tenantId, ctx.tenantId), eq(codeProjects.id, id)));
    await audit(tx, ctx, b.dev !== undefined ? "code.dev_settings" : "code.project_rename", id, {
      name: patch.name,
      dev: patch.dev,
    });
    return { ok: true };
  });
}

export async function deleteProject(ctx: TenantContext, id: string) {
  const p = await withTenant(db(), ctx.tenantId, (tx) => projectOf(tx, ctx, id));
  await stopWorkspace(id, ctx.tenantId);
  await rm(projectDirs(ctx.tenantId, id).root, { recursive: true, force: true });
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx.delete(codeProjects).where(and(eq(codeProjects.tenantId, ctx.tenantId), eq(codeProjects.id, id)));
    await audit(tx, ctx, "code.project_delete", id, { name: p.name, source: p.source, repo: p.repoFullName });
  });
}

export async function getProject(ctx: TenantContext, id: string) {
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const p = await projectOf(tx, ctx, id);
    const tasks = await tx
      .select({
        id: codeProjectTasks.id,
        title: codeProjectTasks.title,
        status: codeProjectTasks.status,
        model: codeProjectTasks.model,
        diffStats: codeProjectTasks.diffStats,
        steps: codeProjectTasks.steps,
        costUsd: codeProjectTasks.costUsd,
        promptTokens: codeProjectTasks.promptTokens,
        completionTokens: codeProjectTasks.completionTokens,
        error: codeProjectTasks.error,
        createdAt: codeProjectTasks.createdAt,
        finishedAt: codeProjectTasks.finishedAt,
      })
      .from(codeProjectTasks)
      .where(and(eq(codeProjectTasks.tenantId, ctx.tenantId), eq(codeProjectTasks.projectId, id)))
      .orderBy(desc(codeProjectTasks.createdAt))
      .limit(30);
    const messages = await tx
      .select()
      .from(codeProjectMessages)
      .where(and(eq(codeProjectMessages.tenantId, ctx.tenantId), eq(codeProjectMessages.projectId, id)))
      .orderBy(desc(codeProjectMessages.createdAt))
      .limit(200);
    const taskIds = tasks.slice(0, 10).map((t) => t.id);
    const steps = taskIds.length
      ? await tx
          .select()
          .from(codeProjectSteps)
          .where(and(eq(codeProjectSteps.tenantId, ctx.tenantId), inArray(codeProjectSteps.taskId, taskIds)))
          .orderBy(asc(codeProjectSteps.seq))
      : [];
    const approvals = await tx
      .select()
      .from(codeProjectApprovals)
      .where(and(eq(codeProjectApprovals.tenantId, ctx.tenantId), eq(codeProjectApprovals.projectId, id)))
      .orderBy(desc(codeProjectApprovals.createdAt))
      .limit(50);
    return { p, tasks, messages: messages.reverse(), steps, approvals };
  });
  const r = getRunning(id);
  return {
    project: publicProject(out.p),
    tasks: out.tasks,
    messages: out.messages,
    steps: out.steps,
    approvals: out.approvals,
    sandbox: r
      ? { running: true, previewUrl: out.p.dev ? previewBase(id, r.key) : null, task: r.task?.id ?? null }
      : { running: false, previewUrl: null, task: null },
  };
}

// ------------------------------------------------------------------------------------------------ sandbox

const SETUP_MARK = ".inferazo-setup";
const LOCK_FILES = new Set(["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "uv.lock", "poetry.lock"]);

async function depsHash(work: string): Promise<string> {
  const h = createHash("sha256");
  for (const f of [
    "package.json",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "requirements.txt",
    "requirements-dev.txt",
    "pyproject.toml",
  ]) {
    h.update(f);
    h.update(await readFile(path.join(work, f)).catch(() => Buffer.alloc(0)));
  }
  return h.digest("hex");
}

/** The preview's dev server command, as /sock/dev.sh (iz-supervise runs it and restarts it when it exits). */
async function writeDev(dirs: { sock: string }, dev: DevConfig | null) {
  const f = path.join(dirs.sock, "dev.sh");
  if (!dev) {
    await rm(f, { force: true });
    return;
  }
  await writeFile(f, `# Written by Inferazo from the project's preview settings.\ncd /work\n${dev.command}\n`, {
    mode: 0o644,
  });
}

/** One running workspace per tenant on Inferazo Cloud (CODE_WS_PER_TENANT): opening another stops the older one. */
async function makeRoom(ctx: TenantContext, keep: string) {
  const max = Number(process.env.CODE_WS_PER_TENANT ?? (loadConfig().mode === "saas" ? 1 : 4));
  const mine = (await import("./runtime"))
    .allRunning()
    .filter((r) => r.tenantId === ctx.tenantId && r.projectId !== keep);
  mine.sort((a, b) => a.lastActive - b.lastActive);
  while (mine.length >= max) {
    const r = mine.shift();
    if (!r) break;
    if (r.task) throw new HttpError(409, "Another project's agent is still working. Stop it or wait.", "busy");
    await stopWorkspace(r.projectId);
    bus.emit(r.projectId, { type: "sandbox", state: "stopped", reason: "another project was opened" });
  }
}

/** Start the project's workspace if needed, install its dependencies when they changed, and start the preview. */
export async function openWorkspace(ctx: TenantContext, id: string): Promise<Running> {
  assertWorkspace();
  const p = await withTenant(db(), ctx.tenantId, async (tx) => {
    assertTrialActive(await getSettings(tx, ctx.tenantId));
    return projectOf(tx, ctx, id);
  });
  if (p.status !== "ready")
    throw new HttpError(
      409,
      p.status === "failed" ? (p.error ?? "This project failed") : "The project is not ready yet",
      "not_ready",
    );
  const existing = getRunning(id);
  if (existing) {
    touch(id);
    return existing;
  }
  await makeRoom(ctx, id);
  const dirs = projectDirs(ctx.tenantId, id);
  const dev = p.dev ?? null;
  const { r, started } = await startWorkspace({
    tenantId: ctx.tenantId,
    projectId: id,
    dirs,
    port: dev?.port ?? 5173,
    stripBase: !!dev?.stripBase,
    extraHosts: p.allowedHosts ?? [],
  });
  if (started) {
    await withTenant(db(), ctx.tenantId, async (tx) => {
      await tx
        .update(codeProjects)
        .set({ lastActiveAt: new Date() })
        .where(and(eq(codeProjects.tenantId, ctx.tenantId), eq(codeProjects.id, id)));
      await audit(tx, ctx, "code.workspace_start", id);
    });
    bus.emit(id, { type: "sandbox", state: "running", previewUrl: dev ? previewBase(id, r.key) : null });
    r.ready = prepare(ctx, p, r).catch((e) => {
      ctx.log.warn("workspace prepare failed", { project_id: id, error: (e as Error).message });
    });
  }
  return r;
}

/** Dependencies (registries open for this run only), then the preview. */
async function prepare(ctx: TenantContext, p: Project, r: Running) {
  const dirs = r.dirs;
  const needs = p.template ? TEMPLATES[p.template as TemplateKey]?.setup !== false : true;
  const hash = await depsHash(dirs.work);
  const mark = path.join(dirs.home, SETUP_MARK);
  const done = (await readFile(mark, "utf8").catch(() => "")).trim();
  if (needs && done !== hash) {
    const log = path.join(dirs.sock, "setup.log");
    await writeFile(log, "");
    bus.emit(p.id, { type: "setup", state: "running" });
    r.registryOpenUntil = Date.now() + 20 * 60_000;
    let out = "";
    const res = await workspace()
      .exec(
        refFor(r),
        ["iz-setup"],
        (chunk) => {
          out += chunk;
          if (out.length > 400_000) out = out.slice(-200_000);
          bus.emit(p.id, terminalEvent("setup", chunk));
        },
        { timeoutMs: 20 * 60_000 },
      )
      .finally(() => {
        r.registryOpenUntil = 0;
      });
    await writeFile(log, out).catch(() => {});
    if (res.exitCode === 0) await writeFile(mark, hash);
    // A template has no lock file: the first install writes one. It is part of the starting point, not a change for
    // Changes to show (1,700 lines of package-lock.json above the agent's edits).
    if (res.exitCode === 0 && p.template) {
      const locks = (await changes(dirs).catch(() => []))
        .filter((f) => f.status === "A" && LOCK_FILES.has(f.path))
        .map((f) => f.path);
      if (locks.length) await accept(dirs, locks, "Lock file from the first install").catch(() => {});
    }
    bus.emit(p.id, { type: "setup", state: res.exitCode === 0 ? "done" : "failed" });
    await withTenant(db(), ctx.tenantId, (tx) =>
      addMessage(
        tx,
        ctx.tenantId,
        p.id,
        "system",
        res.exitCode === 0
          ? "Installed the project's dependencies."
          : "Installing the project's dependencies failed; see the Terminal tab.",
      ),
    );
  }
  await writeDev(dirs, p.dev ?? null);
  await workspace()
    .exec(refFor(r), ["iz-dev", "restart"], () => {})
    .catch(() => {});
  bus.emit(p.id, { type: "preview", state: "starting" });
}

export async function closeWorkspace(ctx: TenantContext, id: string) {
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await projectOf(tx, ctx, id);
    await audit(tx, ctx, "code.workspace_stop", id);
  });
  await stopWorkspace(id, ctx.tenantId);
}

export async function restartPreview(ctx: TenantContext, id: string) {
  const p = await withTenant(db(), ctx.tenantId, (tx) => projectOf(tx, ctx, id));
  const r = getRunning(id);
  if (!r) throw new HttpError(409, "The workspace is not running", "not_running");
  if (r.port !== (p.dev?.port ?? 5173) || r.stripBase !== !!p.dev?.stripBase) {
    // The port is fixed when the container starts: a new port needs a new start.
    await stopWorkspace(id);
    return openWorkspace(ctx, id);
  }
  await writeDev(r.dirs, p.dev ?? null);
  await workspace().exec(refFor(r), ["iz-dev", "restart"], () => {});
  return r;
}

export async function terminalLog(ctx: TenantContext, id: string) {
  await withTenant(db(), ctx.tenantId, (tx) => projectOf(tx, ctx, id));
  const dirs = projectDirs(ctx.tenantId, id);
  const tail = async (f: string) => {
    const b = await readFile(path.join(dirs.sock, f), "utf8").catch(() => "");
    return b.length > 60_000 ? b.slice(-60_000) : b;
  };
  return { dev: await tail("dev.log"), setup: await tail("setup.log"), commands: await tail("commands.log") };
}

/** One command a person runs in the sandbox (Terminal tab; installs only: Inferazo Cloud shows the log only). */
export async function runCommand(ctx: TenantContext, id: string, commandRaw: unknown) {
  if (loadConfig().mode === "saas")
    throw new HttpError(403, "app.inferazo.com shows the terminal log only", "log_only");
  const command = String(commandRaw ?? "").trim();
  if (!command || command.length > 2000) throw new HttpError(400, "Type a command");
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await projectOf(tx, ctx, id);
    await audit(tx, ctx, "code.command", id, { command: command.slice(0, 200) });
  });
  const r = await openWorkspace(ctx, id);
  if (r.task) throw new HttpError(409, "The agent is working; run commands when it has finished", "busy");
  const log = path.join(r.dirs.sock, "commands.log");
  let out = `$ ${command}\n`;
  bus.emit(id, terminalEvent("command", out));
  const res = await workspace().exec(
    refFor(r),
    ["iz-run", command],
    (c) => {
      out += c;
      bus.emit(id, terminalEvent("command", c));
    },
    { timeoutMs: 11 * 60_000 },
  );
  const prev = await readFile(log, "utf8").catch(() => "");
  await writeFile(log, `${prev}${out}[exit ${res.exitCode}]\n`.slice(-200_000));
  bus.emit(id, { type: "files" });
  return { exitCode: res.exitCode, output: out.slice(-50_000) };
}

// ------------------------------------------------------------------------------------------------ files

const HIDDEN = new Set([
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  "dist",
  ".git",
  ".pytest_cache",
  ".vite",
  ".cache",
]);
const MAX_FILE = 1024 * 1024;

export async function listFiles(ctx: TenantContext, id: string) {
  await withTenant(db(), ctx.tenantId, (tx) => projectOf(tx, ctx, id));
  touch(id);
  const work = projectDirs(ctx.tenantId, id).work;
  const out: { path: string; dir: boolean; size: number }[] = [];
  const walk = async (dir: string, rel: string, depth: number) => {
    if (depth > 12 || out.length >= 3000) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) =>
      a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1,
    );
    for (const e of entries) {
      if (out.length >= 3000) return;
      if (e.isSymbolicLink()) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (HIDDEN.has(e.name)) continue;
        out.push({ path: r, dir: true, size: 0 });
        await walk(path.join(dir, e.name), r, depth + 1);
      } else if (e.isFile()) {
        if (e.name === SETUP_MARK) continue;
        out.push({ path: r, dir: false, size: (await stat(path.join(dir, e.name)).catch(() => ({ size: 0 }))).size });
      }
    }
  };
  await walk(work, "", 0);
  return out;
}

/** The absolute path of a project file, refusing anything that leaves the work tree (symlinks included). */
async function filePath(work: string, rel: string): Promise<string> {
  const r = safeRel(rel);
  const abs = path.join(work, r);
  const real = await realpath(abs).catch(() => null);
  const root = await realpath(work);
  if (real && real !== root && !real.startsWith(root + path.sep))
    throw new HttpError(400, "That file is outside the project");
  const st = await lstat(abs).catch(() => null);
  if (st?.isSymbolicLink()) throw new HttpError(400, "Links are not opened");
  return abs;
}

export async function readProjectFile(ctx: TenantContext, id: string, rel: string) {
  await withTenant(db(), ctx.tenantId, (tx) => projectOf(tx, ctx, id));
  touch(id);
  let abs: string;
  try {
    abs = await filePath(projectDirs(ctx.tenantId, id).work, rel);
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, (e as Error).message);
  }
  const st = await stat(abs).catch(() => null);
  if (!st?.isFile()) throw new HttpError(404, "No such file");
  if (st.size > MAX_FILE) return { path: rel, binary: true, size: st.size, content: null };
  const buf = await readFile(abs);
  const binary = buf.subarray(0, 8000).includes(0);
  return { path: rel, binary, size: st.size, content: binary ? null : buf.toString("utf8") };
}

export async function writeProjectFile(ctx: TenantContext, id: string, rel: string, content: unknown) {
  if (typeof content !== "string") throw new HttpError(400, "content must be text");
  if (Buffer.byteLength(content) > MAX_FILE) throw new HttpError(413, "Files over 1 MB are not edited here");
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await projectOf(tx, ctx, id);
    await audit(tx, ctx, "code.file_save", id, { path: String(rel).slice(0, 300) });
  });
  touch(id);
  const work = projectDirs(ctx.tenantId, id).work;
  let abs: string;
  try {
    abs = await filePath(work, rel);
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, (e as Error).message);
  }
  await mkdir(path.dirname(abs), { recursive: true, mode: 0o777 });
  await writeFile(abs, content, { mode: 0o666 });
  bus.emit(id, { type: "file", path: rel, by: "person" });
  return { ok: true };
}

// ------------------------------------------------------------------------------------------------ changes

export async function listChanges(ctx: TenantContext, id: string) {
  const p = await withTenant(db(), ctx.tenantId, (tx) => projectOf(tx, ctx, id));
  touch(id);
  const files = await changes(projectDirs(ctx.tenantId, id));
  return {
    files,
    stats: stats(files),
    base: p.source === "repo" ? `${p.defaultBranch} (${(p.baseSha ?? "").slice(0, 7)})` : "last accepted state",
  };
}

export async function decideChanges(ctx: TenantContext, id: string, b: Record<string, unknown>) {
  const action = b.action;
  if (action !== "accept" && action !== "revert") throw new HttpError(400, "action is accept or revert");
  const paths = Array.isArray(b.paths) ? b.paths.map(String).slice(0, 500) : [];
  if (!paths.length) throw new HttpError(400, "Pick at least one file");
  const dirs = projectDirs(ctx.tenantId, id);
  await withTenant(db(), ctx.tenantId, (tx) => projectOf(tx, ctx, id));
  const r = getRunning(id);
  if (r?.task && action === "revert")
    throw new HttpError(409, "The agent is working; revert when it has finished", "busy");
  try {
    if (action === "accept")
      await accept(dirs, paths, `Accepted ${paths.length === 1 ? paths[0] : `${paths.length} files`}`);
    else await restore(dirs, paths);
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
  await withTenant(db(), ctx.tenantId, (tx) =>
    audit(tx, ctx, action === "accept" ? "code.changes_accept" : "code.changes_revert", id, {
      paths: paths.slice(0, 50),
    }),
  );
  for (const pth of paths) bus.emit(id, { type: "file", path: pth, by: "person" });
  bus.emit(id, { type: "changes" });
  return listChanges(ctx, id);
}

// ------------------------------------------------------------------------------------------------ pull request

export async function prDraft(ctx: TenantContext, id: string) {
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const p = await projectOf(tx, ctx, id);
    const tasks = await tx
      .select()
      .from(codeProjectTasks)
      .where(
        and(
          eq(codeProjectTasks.tenantId, ctx.tenantId),
          eq(codeProjectTasks.projectId, id),
          eq(codeProjectTasks.status, "done"),
        ),
      )
      .orderBy(asc(codeProjectTasks.createdAt))
      .limit(20);
    const replies = await tx
      .select()
      .from(codeProjectMessages)
      .where(
        and(
          eq(codeProjectMessages.tenantId, ctx.tenantId),
          eq(codeProjectMessages.projectId, id),
          eq(codeProjectMessages.role, "agent"),
        ),
      )
      .orderBy(asc(codeProjectMessages.createdAt));
    const summary = new Map(replies.map((m) => [m.taskId, m.content]));
    const title = (tasks.at(-1)?.title ?? `Changes from ${p.name}`).slice(0, 120);
    const body = [
      "Changes made in an Inferazo code workspace by the coding agent and reviewed by a person before this pull request was opened.",
      "",
      ...tasks.map(
        (t) =>
          `### ${t.title}\n${(summary.get(t.id) ?? "")
            .replace(/^NEED_PACKAGE:.*$/gm, "")
            .trim()
            .slice(0, 1500)}`,
      ),
    ].join("\n");
    return {
      title,
      body,
      branch: p.branch,
      base: p.defaultBranch,
      canCreate: p.source === "repo" && !!p.tokenEnc && !p.prUrl,
      prUrl: p.prUrl,
    };
  });
}

export async function createPullRequest(ctx: TenantContext, id: string, b: Record<string, unknown>) {
  assertWorkspace();
  const title = String(b.title ?? "")
    .trim()
    .slice(0, 200);
  const body = String(b.body ?? "").slice(0, 20000);
  if (!title) throw new HttpError(400, "The pull request needs a title");
  const p = await withTenant(db(), ctx.tenantId, (tx) => projectOf(tx, ctx, id));
  if (p.source !== "repo" || !p.provider || !p.repoFullName || !p.cloneUrl || !p.defaultBranch || !p.branch)
    throw new HttpError(409, "Only projects connected to a repository can open a pull request");
  if (!p.tokenEnc) throw new HttpError(409, "This repository was connected read-only, without a token", "read_only");
  if (p.prUrl) throw new HttpError(409, "This project already opened its pull request");
  if (getRunning(id)?.task) throw new HttpError(409, "The agent is working; wait for it to finish", "busy");
  const { assertAgentBranch } = await import("../coding/git");
  assertAgentBranch(p.branch, p.defaultBranch);
  const approvalId = randomUUID();
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx.insert(codeProjectApprovals).values({
      id: approvalId,
      tenantId: ctx.tenantId,
      projectId: id,
      kind: "pr",
      detail: { title, branch: p.branch, base: p.defaultBranch },
      status: "approved",
      decidedBy: ctx.email,
      decidedAt: new Date(),
    });
  });
  const dirs = projectDirs(ctx.tenantId, id);
  try {
    const token = await usableToken(p);
    if (!token) throw new Error("no token");
    const files = await changes(dirs);
    const { commitsSince } = await import("./snapshots");
    if (!files.length && (await commitsSince(dirs, p.baseSha ?? "HEAD")) === 0)
      throw new HttpError(409, "There is nothing to put in a pull request yet");
    await commitAll(dirs, title);
    const sha = await pushBranch(dirs, p.cloneUrl, { provider: p.provider as Forge, token }, p.branch);
    const pr = await openPullRequest(
      p.provider as Forge,
      { fullName: p.repoFullName, defaultBranch: p.defaultBranch, token },
      { branch: p.branch, title, body },
    );
    await withTenant(db(), ctx.tenantId, async (tx) => {
      await tx
        .update(codeProjects)
        .set({ prUrl: pr.url, updatedAt: new Date() })
        .where(and(eq(codeProjects.tenantId, ctx.tenantId), eq(codeProjects.id, id)));
      await tx
        .update(codeProjectApprovals)
        .set({ status: "done", detail: { title, branch: p.branch, base: p.defaultBranch, sha, url: pr.url } })
        .where(and(eq(codeProjectApprovals.tenantId, ctx.tenantId), eq(codeProjectApprovals.id, approvalId)));
      await addMessage(
        tx,
        ctx.tenantId,
        id,
        "system",
        `Pushed ${p.branch} and opened a pull request: ${pr.url ?? "(see your provider)"}. Nothing was merged.`,
      );
      await audit(tx, ctx, "code.pr_create", id, {
        branch: p.branch,
        base: p.defaultBranch,
        sha,
        url: pr.url,
        repo: p.repoFullName,
      });
    });
    return { url: pr.url, branch: p.branch };
  } catch (e) {
    const msg = (e as Error).message.replace(/(gh[pousr]_|github_pat_|glpat-)[A-Za-z0-9_]+/g, "***").slice(0, 400);
    await withTenant(db(), ctx.tenantId, async (tx) => {
      await tx
        .update(codeProjectApprovals)
        .set({ status: "failed", detail: { title, error: msg } })
        .where(and(eq(codeProjectApprovals.tenantId, ctx.tenantId), eq(codeProjectApprovals.id, approvalId)));
      await addMessage(tx, ctx.tenantId, id, "system", `Could not open the pull request: ${msg}`);
    });
    if (e instanceof HttpError) throw e;
    throw new HttpError(502, msg, e instanceof ForgeError ? "provider_refused" : "push_failed");
  }
}

// ------------------------------------------------------------------------------------------------ approvals

/** Pending approvals across the workspace (shown with the bots' approvals). */
export async function pendingCodeApprovals(tx: Tx, ctx: TenantContext) {
  const rows = await tx
    .select({
      id: codeProjectApprovals.id,
      projectId: codeProjectApprovals.projectId,
      kind: codeProjectApprovals.kind,
      detail: codeProjectApprovals.detail,
      createdAt: codeProjectApprovals.createdAt,
      project: codeProjects.name,
      createdBy: codeProjects.createdBy,
    })
    .from(codeProjectApprovals)
    .innerJoin(
      codeProjects,
      and(
        eq(codeProjects.tenantId, codeProjectApprovals.tenantId),
        eq(codeProjects.id, codeProjectApprovals.projectId),
      ),
    )
    .where(and(eq(codeProjectApprovals.tenantId, ctx.tenantId), eq(codeProjectApprovals.status, "pending")))
    .orderBy(desc(codeProjectApprovals.createdAt));
  return rows.filter((r) => isAdmin(ctx) || r.createdBy === ctx.userId);
}

export { normaliseHost };
