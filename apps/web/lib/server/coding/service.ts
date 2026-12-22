import { createHash, randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { decryptSecret, loadConfig, staysOnNetwork, tenantPrefix } from "@inferazo/core";
import {
  codeEvents,
  codeRepos,
  codeTasks,
  logActivity,
  modelSources,
  PgSpendMeter,
  type Tx,
  withTenant,
} from "@inferazo/db";
import { assertAllowedHost } from "@inferazo/gateway";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { TenantContext } from "../context";
import { assertRunsHere, getFeature, sealFor, setFeature, unsealFor } from "../features";
import { HttpError } from "../http";
import { saasModels } from "../models";
import { db } from "../services";
import { assertTrialActive, getSettings } from "../tenants";
import {
  branchSlug,
  checkoutPaths,
  cloneRepo,
  commitAndPush,
  GitError,
  type Provider,
  remoteDefaultBranch,
  workDiff,
} from "./git";
import { packageRequests } from "./pi-events";
import { defaultApiBase, defaultCloneUrl, openMergeRequest, ProviderError } from "./providers";
import { type RelayTarget, startRelay } from "./relay";
import { codeRunner } from "./runner";

/**
 * The coding area (S.code, S.codetask, S.coderepos). A task is a fresh clone of one connected repository; each
 * turn (the first instruction and every follow-up) runs the agent once in its sandbox on that same work tree;
 * after each turn the server records the agent's steps and reply and recomputes the diff. A person approves the
 * diff; only then does the server commit, push a new inferazo/ branch and open a merge request. The agent never
 * holds a git credential and nothing here can push to the default branch or merge.
 */
export interface CodeConfig {
  agent: "pi";
  /** null = the mode's default (saas: OpenRouter ZDR; onprem: this server's model). */
  sourceId: string | null;
  model: string | null;
  internet: "none" | "mirror";
}

export const DEFAULT_CODE_CONFIG: CodeConfig = { agent: "pi", sourceId: null, model: null, internet: "none" };
export const PROVIDERS: Provider[] = ["github", "gitlab", "gitea", "git"];
const ACTIVE = new Set(["queued", "running"]);

export async function codeConfig(tx: Tx, tenantId: string): Promise<CodeConfig> {
  const f = await getFeature<Record<string, unknown>>(tx, tenantId, "code");
  return { ...DEFAULT_CODE_CONFIG, ...(f.config as Partial<CodeConfig>), agent: "pi" };
}

// ---------------------------------------------------------------------------------------------------- model

export interface CodeTarget extends RelayTarget {
  metered: boolean;
  sourceName: string;
}

export async function resolveCodeTarget(tx: Tx, tenantId: string, c: CodeConfig): Promise<CodeTarget> {
  const cfg = loadConfig();
  if (cfg.mode === "saas") {
    const key = cfg.openrouter.apiKey;
    if (!key) throw new HttpError(503, "The hosted model source is not configured", "no_model");
    const model = c.model && saasModels().includes(c.model) ? c.model : cfg.openrouter.defaultModel;
    return {
      baseUrl: cfg.openrouter.baseUrl,
      apiKey: key,
      model,
      openrouter: true,
      metered: true,
      sourceName: "OpenRouter (zero-retention providers only)",
    };
  }
  if (c.sourceId) {
    const [src] = await tx
      .select()
      .from(modelSources)
      .where(and(eq(modelSources.tenantId, tenantId), eq(modelSources.id, c.sourceId)));
    if (!src?.enabled) throw new HttpError(503, "The model source chosen for coding is off or missing", "no_model");
    if (src.kind === "openrouter" && !src.allowedUses.includes("code")) {
      throw new HttpError(
        403,
        "OpenRouter is not allowed for coding. An admin can allow it in Coding settings.",
        "cloud_not_allowed",
      );
    }
    const model = c.model && src.models.includes(c.model) ? c.model : (src.defaultModel ?? src.models[0]);
    if (!model) throw new HttpError(503, "The chosen model source has no model selected", "no_model");
    return {
      baseUrl: src.baseUrl,
      apiKey: src.apiKeyEnc ? decryptSecret(src.apiKeyEnc, cfg.appSecret) : undefined,
      model,
      openrouter: src.kind === "openrouter",
      metered: src.kind === "openrouter",
      sourceName: src.name,
    };
  }
  const lm = cfg.localModel;
  if (!lm.baseUrl || !lm.model) throw new HttpError(503, "No local model is configured", "no_model");
  return {
    baseUrl: lm.baseUrl,
    apiKey: lm.apiKey,
    model: lm.model,
    openrouter: false,
    metered: false,
    sourceName: "This server",
  };
}

/** Models an admin can pick for coding. */
export async function modelChoices(tx: Tx, tenantId: string) {
  const cfg = loadConfig();
  if (cfg.mode === "saas") {
    return saasModels().map((m) => ({ sourceId: null, sourceName: "OpenRouter (ZDR)", model: m, cloud: true }));
  }
  const out: { sourceId: string | null; sourceName: string; model: string; cloud: boolean }[] = [];
  if (cfg.localModel.model)
    out.push({
      sourceId: null,
      sourceName: "This server",
      model: cfg.localModel.model,
      cloud: !staysOnNetwork(cfg.localModel.baseUrl ?? ""),
    });
  const rows = await tx.select().from(modelSources).where(eq(modelSources.tenantId, tenantId));
  for (const s of rows.filter((r) => r.enabled))
    for (const m of s.models)
      out.push({
        sourceId: s.id,
        sourceName: s.name,
        model: m,
        cloud: s.kind === "openrouter" || !staysOnNetwork(s.baseUrl),
      });
  return out;
}

// ------------------------------------------------------------------------------------------------ settings

export async function saveCodeConfig(ctx: TenantContext, b: Record<string, unknown>) {
  // Sandbox internet only matters where sandboxes run; the model choice also serves the Ask Code tab.
  if (b.internet !== undefined) assertRunsHere("code");
  const internet =
    b.internet === "mirror" ? "mirror" : b.internet === "none" || b.internet === undefined ? undefined : null;
  if (internet === null) throw new HttpError(400, "Sandbox internet is none or mirror");
  if (b.agent !== undefined && b.agent !== "pi") throw new HttpError(400, "pi is the only coding agent installed");
  const sourceId = b.sourceId === undefined ? undefined : b.sourceId === null ? null : String(b.sourceId);
  const model = b.model === undefined ? undefined : b.model === null ? null : String(b.model).slice(0, 200);
  return withTenant(db(), ctx.tenantId, async (tx) => {
    if (sourceId) {
      const [src] = await tx
        .select()
        .from(modelSources)
        .where(and(eq(modelSources.tenantId, ctx.tenantId), eq(modelSources.id, sourceId)));
      if (!src) throw new HttpError(404, "Not found");
      // Choosing a cloud source here is the admin allowing it for this one use.
      if (src.kind === "openrouter" && !src.allowedUses.includes("code")) {
        await tx
          .update(modelSources)
          .set({ allowedUses: [...src.allowedUses, "code"] })
          .where(and(eq(modelSources.tenantId, ctx.tenantId), eq(modelSources.id, sourceId)));
      }
    }
    const patch: Partial<CodeConfig> = { agent: "pi" };
    if (internet) patch.internet = internet;
    if (sourceId !== undefined) patch.sourceId = sourceId;
    if (model !== undefined) patch.model = model;
    await setFeature(tx, ctx.tenantId, "code", patch, ctx.userId);
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "code.settings",
      targetType: "code",
      detail: patch,
    });
    return codeConfig(tx, ctx.tenantId);
  });
}

// --------------------------------------------------------------------------------------------------- repos

const allowLocal = () => process.env.CODING_ALLOW_LOCAL_REMOTES === "1";

/** Remote and API addresses: https (onprem also http on the office network); file:// only in tests. */
export async function checkRemoteUrl(v: string, what: string): Promise<string> {
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new HttpError(400, `${what} must be a URL`);
  }
  if (u.username || u.password) throw new HttpError(400, `Put the token in the token field, not in the ${what}`);
  const mode = loadConfig().mode;
  const ok =
    u.protocol === "https:" ||
    (u.protocol === "http:" && (mode === "onprem" || allowLocal())) ||
    (u.protocol === "file:" && allowLocal());
  if (!ok)
    throw new HttpError(400, `${what} must be https${mode === "onprem" ? " or http on the office network" : ""}`);
  if (u.protocol !== "file:" && !allowLocal()) {
    try {
      await assertAllowedHost(u.hostname, mode);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
  }
  return u.protocol === "file:" ? v : u.toString().replace(/\/+$/, "");
}

export function publicRepo(r: typeof codeRepos.$inferSelect) {
  const { tokenEnc, ...rest } = r;
  return { ...rest, hasToken: !!tokenEnc };
}

async function repoOf(tx: Tx, tenantId: string, id: string) {
  const [r] = await tx
    .select()
    .from(codeRepos)
    .where(and(eq(codeRepos.tenantId, tenantId), eq(codeRepos.id, id)));
  if (!r) throw new HttpError(404, "Not found");
  return r;
}

function repoToken(r: typeof codeRepos.$inferSelect): string | null {
  return r.tokenEnc ? unsealFor<{ token: string }>(r.tenantId, `code_repo:${r.id}`, r.tokenEnc).token : null;
}

export async function addRepo(ctx: TenantContext, b: Record<string, unknown>) {
  // A repository is only of use to the repo agent, which needs a sandbox: refuse it where none runs.
  assertRunsHere("code");
  const provider = String(b.provider ?? "") as Provider;
  if (!PROVIDERS.includes(provider)) throw new HttpError(400, `Provider must be one of ${PROVIDERS.join(", ")}`);
  const fullName = String(b.fullName ?? "").trim();
  if (!/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+$/.test(fullName) || fullName.length > 200)
    throw new HttpError(400, "Repository must look like owner/name");
  const token = typeof b.token === "string" && b.token.trim() ? b.token.trim() : null;
  if (provider !== "git" && !token)
    throw new HttpError(400, "A scoped token is needed to push a branch and open a merge request");
  const apiRaw = typeof b.apiBase === "string" && b.apiBase.trim() ? b.apiBase.trim() : defaultApiBase(provider);
  if (provider === "gitea" && !apiRaw)
    throw new HttpError(400, "The office git server's API address is needed (…/api/v1)");
  const apiBase = apiRaw ? await checkRemoteUrl(apiRaw, "API address") : null;
  const cloneRaw =
    typeof b.cloneUrl === "string" && b.cloneUrl.trim()
      ? b.cloneUrl.trim()
      : defaultCloneUrl(provider, fullName, apiBase);
  if (!cloneRaw) throw new HttpError(400, "The clone address is needed");
  const cloneUrl = await checkRemoteUrl(cloneRaw, "clone address");
  let defaultBranch: string;
  try {
    defaultBranch = await remoteDefaultBranch(cloneUrl, { provider, token });
  } catch (e) {
    throw new HttpError(
      422,
      `Could not reach the repository with this token: ${(e as Error).message}`,
      "repo_unreachable",
    );
  }
  const id = randomUUID();
  const row = await withTenant(db(), ctx.tenantId, async (tx) => {
    const dup = await tx
      .select({ id: codeRepos.id })
      .from(codeRepos)
      .where(and(eq(codeRepos.tenantId, ctx.tenantId), eq(codeRepos.fullName, fullName)));
    if (dup.length) throw new HttpError(409, "That repository is already connected");
    const [r] = await tx
      .insert(codeRepos)
      .values({
        id,
        tenantId: ctx.tenantId,
        provider,
        fullName,
        cloneUrl,
        apiBase,
        defaultBranch,
        tokenEnc: token ? sealFor(ctx.tenantId, `code_repo:${id}`, { token }) : null,
        tokenHint: token ? `…${token.slice(-4)}` : null,
        createdBy: ctx.userId,
      })
      .returning();
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "code.repo_add",
      targetType: "code_repo",
      targetId: id,
      detail: { provider, fullName, defaultBranch },
    });
    return r;
  });
  if (!row) throw new HttpError(500, "Could not save the repository");
  return publicRepo(row);
}

export async function removeRepo(ctx: TenantContext, id: string) {
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const r = await repoOf(tx, ctx.tenantId, id);
    await tx.delete(codeRepos).where(and(eq(codeRepos.tenantId, ctx.tenantId), eq(codeRepos.id, id)));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "code.repo_remove",
      targetType: "code_repo",
      targetId: id,
      detail: { fullName: r.fullName },
    });
  });
}

export async function listRepos(ctx: TenantContext) {
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx.select().from(codeRepos).where(eq(codeRepos.tenantId, ctx.tenantId)).orderBy(asc(codeRepos.createdAt)),
  );
  return rows.map(publicRepo);
}

// --------------------------------------------------------------------------------------------------- tasks

const isAdmin = (ctx: TenantContext) => ctx.role === "owner" || ctx.role === "admin";

function taskRoot(tenantId: string, taskId: string): string {
  const base = process.env.CODING_SCRATCH_DIR ?? loadConfig().storageDir;
  return path.resolve(base, tenantPrefix(tenantId), "code", taskId);
}

async function taskOf(tx: Tx, ctx: TenantContext, id: string) {
  const [t] = await tx
    .select()
    .from(codeTasks)
    .where(and(eq(codeTasks.tenantId, ctx.tenantId), eq(codeTasks.id, id)));
  if (!t || (!isAdmin(ctx) && t.createdBy !== ctx.userId)) throw new HttpError(404, "Not found");
  return t;
}

export async function listTasks(ctx: TenantContext) {
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const where = isAdmin(ctx)
      ? eq(codeTasks.tenantId, ctx.tenantId)
      : and(eq(codeTasks.tenantId, ctx.tenantId), eq(codeTasks.createdBy, ctx.userId));
    const rows = await tx
      .select({
        id: codeTasks.id,
        title: codeTasks.title,
        status: codeTasks.status,
        repoId: codeTasks.repoId,
        repo: codeRepos.fullName,
        mrUrl: codeTasks.mrUrl,
        diffStats: codeTasks.diffStats,
        createdAt: codeTasks.createdAt,
        updatedAt: codeTasks.updatedAt,
      })
      .from(codeTasks)
      .innerJoin(codeRepos, and(eq(codeRepos.tenantId, codeTasks.tenantId), eq(codeRepos.id, codeTasks.repoId)))
      .where(where)
      .orderBy(desc(codeTasks.createdAt))
      .limit(100);
    return rows;
  });
}

export async function getTask(ctx: TenantContext, id: string) {
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const t = await taskOf(tx, ctx, id);
    const repo = await repoOf(tx, ctx.tenantId, t.repoId);
    const events = await tx
      .select()
      .from(codeEvents)
      .where(and(eq(codeEvents.tenantId, ctx.tenantId), eq(codeEvents.taskId, id)))
      .orderBy(asc(codeEvents.createdAt));
    const config = await codeConfig(tx, ctx.tenantId);
    return { task: t, repo: publicRepo(repo), events, internet: config.internet };
  });
}

async function addEvent(
  tx: Tx,
  tenantId: string,
  taskId: string,
  kind: string,
  content: string,
  author: string | null,
  meta: Record<string, unknown> = {},
) {
  await tx.insert(codeEvents).values({ id: randomUUID(), tenantId, taskId, kind, content, author, meta });
}

export async function createTask(ctx: TenantContext, b: Record<string, unknown>) {
  assertRunsHere("code");
  const prompt = String(b.prompt ?? "").trim();
  if (!prompt) throw new HttpError(400, "Say what the agent should do");
  if (prompt.length > 8000) throw new HttpError(400, "Keep the instruction under 8,000 characters");
  const repoId = String(b.repoId ?? "");
  const id = randomUUID();
  const title = (
    typeof b.title === "string" && b.title.trim() ? b.title.trim() : (prompt.split(/[.\n]/)[0] ?? prompt)
  ).slice(0, 120);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    assertTrialActive(await getSettings(tx, ctx.tenantId));
    await repoOf(tx, ctx.tenantId, repoId);
    const config = await codeConfig(tx, ctx.tenantId);
    const target = await resolveCodeTarget(tx, ctx.tenantId, config);
    await tx.insert(codeTasks).values({
      id,
      tenantId: ctx.tenantId,
      repoId,
      title,
      prompt,
      status: "queued",
      branch: branchSlug(title, id),
      agent: "pi",
      model: target.model,
      createdBy: ctx.userId,
    });
    await addEvent(tx, ctx.tenantId, id, "user", prompt, ctx.name || ctx.email, { userId: ctx.userId });
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "code.task_start",
      targetType: "code_task",
      targetId: id,
      detail: { repoId, model: target.model, source: target.sourceName },
    });
  });
  void runTurn(ctx, id, { first: true });
  return { id };
}

async function claim(ctx: TenantContext, id: string, from: string[]): Promise<boolean> {
  const r = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .update(codeTasks)
      .set({ status: "running", error: null, updatedAt: new Date() })
      .where(and(eq(codeTasks.tenantId, ctx.tenantId), eq(codeTasks.id, id), inArray(codeTasks.status, from)))
      .returning({ id: codeTasks.id }),
  );
  return r.length === 1;
}

function conversation(events: (typeof codeEvents.$inferSelect)[]): string {
  return events
    .filter((e) => e.kind === "user" || e.kind === "agent" || e.kind === "system")
    .map((e) => `${e.kind === "agent" ? "You (agent)" : e.kind === "system" ? "Server" : "Person"}: ${e.content}`)
    .join("\n\n");
}

function relayChat(socketPath: string, model: string, prompt: string): Promise<string> {
  return new Promise((ok, bad) => {
    // Short side questions from the runner. Without the no-thinking switch a thinking model (Qwen4) spent all of
    // max_tokens 200 on reasoning and returned an empty answer; 1024 leaves room if a server ignores the switch.
    const body = JSON.stringify({
      model,
      messages: [{ role: "user", content: prompt }],
      max_tokens: 1024,
      chat_template_kwargs: { enable_thinking: false },
    });
    const req = http.request(
      { socketPath, path: "/v1/chat/completions", method: "POST", headers: { "content-type": "application/json" } },
      (res) => {
        let raw = "";
        res.on("data", (c) => {
          raw += c;
        });
        res.on("end", () => {
          try {
            const j = JSON.parse(raw);
            if ((res.statusCode ?? 500) >= 300) bad(new Error(j.error ?? `relay ${res.statusCode}`));
            else ok(String(j.choices?.[0]?.message?.content ?? ""));
          } catch (e) {
            bad(e);
          }
        });
      },
    );
    req.on("error", bad);
    req.end(body);
  });
}

/**
 * One agent turn. Runs in the background of the request that started it; the task row carries its state.
 * first: clone the repository; mirror: a person allowed the package mirror for this turn.
 */
export async function runTurn(ctx: TenantContext, id: string, o: { first?: boolean; mirror?: boolean } = {}) {
  const tenantId = ctx.tenantId;
  if (!(await claim(ctx, id, o.first ? ["queued"] : ["ready", "needs_you", "failed"]))) return;
  const sockDir = path.join(
    process.env.CODING_SCRATCH_DIR
      ? path.join(process.env.CODING_SCRATCH_DIR, "runs")
      : (process.env.CODING_RUN_DIR ?? os.tmpdir()),
    `izc-${createHash("sha256").update(`${tenantId}:${id}:${Date.now()}`).digest("hex").slice(0, 12)}`,
  );
  let relay: Awaited<ReturnType<typeof startRelay>> | undefined;
  const totals = { prompt: 0, completion: 0, cost: 0, calls: 0, model: "" };
  try {
    const { task, repo, events, target, config } = await withTenant(db(), tenantId, async (tx) => {
      const [task] = await tx
        .select()
        .from(codeTasks)
        .where(and(eq(codeTasks.tenantId, tenantId), eq(codeTasks.id, id)));
      if (!task) throw new Error("task vanished");
      const repo = await repoOf(tx, tenantId, task.repoId);
      const events = await tx
        .select()
        .from(codeEvents)
        .where(and(eq(codeEvents.tenantId, tenantId), eq(codeEvents.taskId, id)))
        .orderBy(asc(codeEvents.createdAt));
      const config = await codeConfig(tx, tenantId);
      assertTrialActive(await getSettings(tx, tenantId));
      return { task, repo, events, config, target: await resolveCodeTarget(tx, tenantId, config) };
    });
    const root = taskRoot(tenantId, id);
    const co = checkoutPaths(root);
    let baseSha = task.baseSha;
    if (o.first || !baseSha) {
      baseSha = await cloneRepo(repo.cloneUrl, repo.defaultBranch, root, {
        provider: repo.provider as Provider,
        token: repoToken(repo),
      });
      await withTenant(db(), tenantId, (tx) =>
        tx
          .update(codeTasks)
          .set({ baseSha })
          .where(and(eq(codeTasks.tenantId, tenantId), eq(codeTasks.id, id))),
      );
    }
    await mkdir(sockDir, { recursive: true });
    const meter = new PgSpendMeter(db());
    const sock = path.join(sockDir, "model.sock");
    relay = await startRelay(sock, target, {
      before: async () => (target.metered ? meter.reserve(tenantId, 0.02) : null),
      after: async (r, u) => {
        totals.calls++;
        totals.prompt += u.promptTokens;
        totals.completion += u.completionTokens;
        totals.model = u.model;
        const cost = u.costUsd ?? (target.metered ? 0.02 : 0);
        totals.cost += cost;
        if (r)
          await meter.settle(r as { tenantId: string; amountUsd: number }, {
            tenantId,
            providerKind: target.openrouter ? "openrouter" : "local",
            model: u.model,
            provider: u.provider,
            generationId: u.id,
            promptTokens: u.promptTokens,
            completionTokens: u.completionTokens,
            costUsd: cost,
          });
      },
      failed: async (r) => {
        if (r) await meter.release(r as { tenantId: string; amountUsd: number });
      },
    });
    const mirrorNet = process.env.CODING_MIRROR_NETWORK;
    const result = await codeRunner().runTurn({
      work: co.work,
      sockDir,
      prompt: `Task: ${task.prompt}\n\nConversation so far:\n${conversation(events)}\n\nContinue from the last message.`,
      model: target.model,
      tenantId,
      taskId: id,
      mirror:
        o.mirror && config.internet === "mirror" && mirrorNet
          ? { network: mirrorNet, npmRegistry: process.env.CODING_MIRROR_NPM, pipIndex: process.env.CODING_MIRROR_PIP }
          : null,
      maxSeconds: Number(process.env.CODING_TURN_SECONDS ?? 900),
      chat: (p) => relayChat(sock, target.model, p),
    });
    const diff = await workDiff(co, baseSha);
    const asks = packageRequests(result.reply);
    const failed = result.timedOut || (result.exitCode !== 0 && !result.reply);
    await withTenant(db(), tenantId, async (tx) => {
      await addEvent(
        tx,
        tenantId,
        id,
        "agent",
        result.reply.replace(/^NEED_PACKAGE:.*$/gm, "").trim() ||
          (failed ? "The agent stopped without an answer." : "Done."),
        "pi",
        { steps: result.steps, exitCode: result.exitCode, timedOut: result.timedOut },
      );
      for (const p of asks) {
        await addEvent(tx, tenantId, id, "request", `I'd like to install ${p}. The sandbox has no internet.`, "pi", {
          kind: "package",
          package: p,
          decision: null,
        });
      }
      await tx
        .update(codeTasks)
        .set({
          status: failed ? "failed" : asks.length ? "needs_you" : "ready",
          diff: diff.diff,
          diffStats: diff.stats,
          error: failed
            ? result.timedOut
              ? "The agent ran out of time"
              : result.log.slice(-500) || "The agent failed"
            : null,
          updatedAt: new Date(),
        })
        .where(and(eq(codeTasks.tenantId, tenantId), eq(codeTasks.id, id)));
      await logActivity(tx, {
        tenantId,
        actorId: ctx.userId,
        actorEmail: ctx.email,
        action: "model.call",
        targetType: "code_task",
        targetId: id,
        detail: { use: "code", calls: totals.calls, steps: result.steps.length, files: diff.stats.files },
        model: totals.model || target.model,
        promptTokens: totals.prompt,
        completionTokens: totals.completion,
        costUsd: totals.cost,
      });
    });
  } catch (e) {
    const msg = e instanceof GitError || e instanceof HttpError ? e.message : `The run failed: ${(e as Error).message}`;
    ctx.log.warn("code turn failed", { task_id: id, error: (e as Error).message });
    await withTenant(db(), tenantId, async (tx) => {
      await tx
        .update(codeTasks)
        .set({ status: "failed", error: msg.slice(0, 500), updatedAt: new Date() })
        .where(and(eq(codeTasks.tenantId, tenantId), eq(codeTasks.id, id)));
      await addEvent(tx, tenantId, id, "system", msg.slice(0, 500), null);
    }).catch(() => {});
  } finally {
    await relay?.close().catch(() => {});
    await rm(sockDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function reply(ctx: TenantContext, id: string, text: string) {
  assertRunsHere("code");
  const t = text.trim();
  if (!t) throw new HttpError(400, "Write a message");
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const task = await taskOf(tx, ctx, id);
    if (ACTIVE.has(task.status)) throw new HttpError(409, "The agent is still working");
    if (task.status === "approved" || task.status === "discarded")
      throw new HttpError(409, `This task is ${task.status}`);
    await addEvent(tx, ctx.tenantId, id, "user", t.slice(0, 8000), ctx.name || ctx.email, { userId: ctx.userId });
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "code.message",
      targetType: "code_task",
      targetId: id,
    });
  });
  void runTurn(ctx, id);
}

export async function decideRequest(ctx: TenantContext, id: string, eventId: string, allow: boolean) {
  assertRunsHere("code");
  let mirror = false;
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const task = await taskOf(tx, ctx, id);
    if (task.status !== "needs_you") throw new HttpError(409, "Nothing is waiting for you on this task");
    const [ev] = await tx
      .select()
      .from(codeEvents)
      .where(and(eq(codeEvents.tenantId, ctx.tenantId), eq(codeEvents.taskId, id), eq(codeEvents.id, eventId)));
    if (ev?.kind !== "request") throw new HttpError(404, "Not found");
    if (ev.meta.decision) throw new HttpError(409, "Already answered");
    const config = await codeConfig(tx, ctx.tenantId);
    if (allow && config.internet !== "mirror")
      throw new HttpError(
        403,
        "The sandbox has no internet. An admin can allow a package mirror in Coding settings.",
        "no_mirror",
      );
    if (allow && !isAdmin(ctx)) throw new HttpError(403, "Only admins can allow the package mirror", "forbidden");
    mirror = allow;
    await tx
      .update(codeEvents)
      .set({ meta: { ...ev.meta, decision: allow ? "allowed" : "declined", decidedBy: ctx.email } })
      .where(and(eq(codeEvents.tenantId, ctx.tenantId), eq(codeEvents.id, eventId)));
    const pkg = String(ev.meta.package ?? "the package");
    await addEvent(
      tx,
      ctx.tenantId,
      id,
      "user",
      allow
        ? `Allowed: install ${pkg} from the package mirror, then continue.`
        : `No: don't install ${pkg}; finish without new packages.`,
      ctx.name || ctx.email,
      { userId: ctx.userId },
    );
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "code.request_decision",
      targetType: "code_task",
      targetId: id,
      detail: { package: pkg, allowed: allow },
    });
  });
  void runTurn(ctx, id, { mirror });
}

export async function approve(ctx: TenantContext, id: string) {
  assertRunsHere("code");
  const { task, repo } = await withTenant(db(), ctx.tenantId, async (tx) => {
    const task = await taskOf(tx, ctx, id);
    return { task, repo: await repoOf(tx, ctx.tenantId, task.repoId) };
  });
  if (task.status !== "ready")
    throw new HttpError(409, task.status === "approved" ? "Already approved" : "There is no finished diff to approve");
  if (!task.diffStats?.files) throw new HttpError(409, "The agent changed nothing");
  if (!(await claimApprove(ctx, id))) throw new HttpError(409, "This task changed; reload it");
  const auth = { provider: repo.provider as Provider, token: repoToken(repo) };
  try {
    const sha = await commitAndPush({
      checkout: checkoutPaths(taskRoot(ctx.tenantId, id)),
      url: repo.cloneUrl,
      auth,
      branch: task.branch,
      defaultBranch: repo.defaultBranch,
      message: `${task.title}\n\nMade by the Inferazo coding agent (pi) and approved by ${ctx.email}.`,
    });
    const mr = await openMergeRequest(
      {
        provider: auth.provider,
        fullName: repo.fullName,
        apiBase: repo.apiBase,
        defaultBranch: repo.defaultBranch,
        token: auth.token,
      },
      {
        branch: task.branch,
        title: task.title,
        body: `${task.prompt}\n\n---\nWritten by the Inferazo coding agent (pi) in a sandbox; approved by ${ctx.email}. Review before merging.`,
      },
    );
    await withTenant(db(), ctx.tenantId, async (tx) => {
      await tx
        .update(codeTasks)
        .set({ status: "approved", mrUrl: mr.url, updatedAt: new Date() })
        .where(and(eq(codeTasks.tenantId, ctx.tenantId), eq(codeTasks.id, id)));
      await addEvent(
        tx,
        ctx.tenantId,
        id,
        "system",
        mr.url
          ? `Pushed ${task.branch} and opened a merge request.`
          : `Pushed ${task.branch}. Open the merge request in your git server.`,
        null,
        { sha, mrUrl: mr.url, number: mr.number },
      );
      await logActivity(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorEmail: ctx.email,
        action: "code.approve",
        targetType: "code_task",
        targetId: id,
        detail: { branch: task.branch, sha, mrUrl: mr.url, repo: repo.fullName },
      });
    });
    await rm(taskRoot(ctx.tenantId, id), { recursive: true, force: true }).catch(() => {});
    return { branch: task.branch, mrUrl: mr.url };
  } catch (e) {
    const msg = (e as Error).message.slice(0, 400);
    await withTenant(db(), ctx.tenantId, async (tx) => {
      await tx
        .update(codeTasks)
        .set({ status: "ready", error: msg, updatedAt: new Date() })
        .where(and(eq(codeTasks.tenantId, ctx.tenantId), eq(codeTasks.id, id)));
      await addEvent(tx, ctx.tenantId, id, "system", `Could not open the merge request: ${msg}`, null);
    });
    if (e instanceof GitError || e instanceof ProviderError) throw new HttpError(502, msg, "push_failed");
    throw e;
  }
}

async function claimApprove(ctx: TenantContext, id: string) {
  const r = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .update(codeTasks)
      .set({ status: "approving", updatedAt: new Date() })
      .where(and(eq(codeTasks.tenantId, ctx.tenantId), eq(codeTasks.id, id), eq(codeTasks.status, "ready")))
      .returning({ id: codeTasks.id }),
  );
  return r.length === 1;
}

export async function discard(ctx: TenantContext, id: string) {
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const task = await taskOf(tx, ctx, id);
    if (ACTIVE.has(task.status) || task.status === "approving") throw new HttpError(409, "The agent is still working");
    if (task.status === "approved") throw new HttpError(409, "Already approved");
    await tx
      .update(codeTasks)
      .set({ status: "discarded", updatedAt: new Date() })
      .where(and(eq(codeTasks.tenantId, ctx.tenantId), eq(codeTasks.id, id)));
    await addEvent(tx, ctx.tenantId, id, "system", `Discarded by ${ctx.email}. Nothing was pushed.`, null);
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "code.discard",
      targetType: "code_task",
      targetId: id,
    });
  });
  await rm(taskRoot(ctx.tenantId, id), { recursive: true, force: true }).catch(() => {});
}
