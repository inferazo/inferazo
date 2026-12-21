import { createHash, randomBytes } from "node:crypto";
import { loadConfig, tenantLogger } from "@inferazo/core";
import {
  apiKeys,
  getDb,
  logActivity,
  member,
  runRequestScope,
  setRequestSpace,
  spaces,
  withTenant,
} from "@inferazo/db";
import { TOP_K } from "@inferazo/rag";
import { and, desc, eq } from "drizzle-orm";
import { type ChatMessage, chatWithUsage, PgSpendMeterFactory } from "./ask-deps";
import { answer, type ChatMode } from "./chat-modes";
import type { TenantContext } from "./context";
import { errorPayload, HttpError } from "./http";
import { resolveModel, saasModels } from "./models";
import { db, embedder, vectorStore } from "./services";
import { assertTrialActive, getSettings } from "./tenants";

/**
 * The public API (docs/api.md, OpenAPI at /api/openapi.json): workspace API keys made by an admin, each with
 * scopes and a per-minute rate limit. A request acts as the admin who made the key, inside that key's workspace
 * only; every model call is metered against the workspace's cap like Ask, and lands in the Activity log.
 */
export const API_SCOPES = ["chat", "documents", "bots", "activity:read"] as const;
export type ApiScope = (typeof API_SCOPES)[number];
const PREFIX = "izapi";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export interface ApiContext extends TenantContext {
  keyId: string;
  keyName: string;
  scopes: string[];
}

// ---------------------------------------------------------------------------------------------------------------
// Keys (admin, from a signed-in session)

async function audit(ctx: TenantContext, action: string, targetId: string, detail: Record<string, unknown>) {
  await withTenant(db(), ctx.tenantId, (tx) =>
    logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action,
      targetType: "api_key",
      targetId,
      detail,
    }),
  );
}

export async function createApiKey(
  ctx: TenantContext,
  b: { name?: unknown; scopes?: unknown; ratePerMinute?: unknown },
) {
  const name = String(b.name ?? "")
    .trim()
    .slice(0, 60);
  if (!name) throw new HttpError(400, "Give the key a name");
  const scopes = Array.isArray(b.scopes) ? [...new Set(b.scopes.map(String))] : [];
  if (scopes.length === 0 || scopes.some((s) => !(API_SCOPES as readonly string[]).includes(s)))
    throw new HttpError(400, `Pick at least one of: ${API_SCOPES.join(", ")}`);
  const rate = Math.floor(Number(b.ratePerMinute ?? 60));
  if (!Number.isFinite(rate) || rate < 1 || rate > 600) throw new HttpError(400, "Requests a minute: 1 to 600");
  const id = crypto.randomUUID();
  const token = `${PREFIX}.${ctx.tenantId}.${randomBytes(32).toString("base64url")}`;
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx.insert(apiKeys).values({
      id,
      tenantId: ctx.tenantId,
      name,
      tokenHash: sha(token),
      tokenHint: `${token.slice(0, 6)}…${token.slice(-4)}`,
      scopes,
      ratePerMinute: rate,
      spaceId: ctx.spaceId ?? null,
      createdBy: ctx.userId,
    }),
  );
  await audit(ctx, "admin.api_key_create", id, { name, scopes, rate_per_minute: rate });
  return { id, name, scopes, ratePerMinute: rate, key: token };
}

export async function listApiKeys(ctx: TenantContext) {
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx.select().from(apiKeys).where(eq(apiKeys.tenantId, ctx.tenantId)).orderBy(desc(apiKeys.createdAt)),
  );
  return rows.map(({ tokenHash: _h, ...r }) => r);
}

export async function revokeApiKey(ctx: TenantContext, id: string) {
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .update(apiKeys)
      .set({ revokedAt: new Date() })
      .where(and(eq(apiKeys.tenantId, ctx.tenantId), eq(apiKeys.id, id)))
      .returning(),
  );
  if (!rows.length) throw new HttpError(404, "Not found");
  await audit(ctx, "admin.api_key_revoke", id, { name: rows[0]?.name });
}

// ---------------------------------------------------------------------------------------------------------------
// Authentication and rate limits

/** Sliding one-minute window per key, in this process (one web process per install). */
const windows = new Map<string, number[]>();

export function takeRate(keyId: string, perMinute: number, now = Date.now()): { ok: boolean; retryAfter: number } {
  const w = (windows.get(keyId) ?? []).filter((t) => now - t < 60_000);
  if (w.length >= perMinute) {
    windows.set(keyId, w);
    return { ok: false, retryAfter: Math.max(1, Math.ceil((60_000 - (now - (w[0] ?? now))) / 1000)) };
  }
  w.push(now);
  windows.set(keyId, w);
  if (windows.size > 10_000) for (const [k, v] of windows) if (!v.some((t) => now - t < 60_000)) windows.delete(k);
  return { ok: true, retryAfter: 0 };
}

const lastTouched = new Map<string, number>();

export async function apiAuth(req: Request, scope: ApiScope): Promise<ApiContext> {
  const h = req.headers.get("authorization") ?? "";
  const token = /^Bearer\s+(\S+)$/i.exec(h)?.[1] ?? req.headers.get("x-api-key") ?? "";
  const [prefix, tenantId, secret] = token.split(".");
  if (prefix !== PREFIX || !tenantId || !secret || !/^[A-Za-z0-9_-]{1,128}$/.test(tenantId))
    throw new HttpError(401, "Send a workspace API key: Authorization: Bearer izapi.…", "invalid_api_key");
  const [k] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(apiKeys)
      .where(and(eq(apiKeys.tenantId, tenantId), eq(apiKeys.tokenHash, sha(token)))),
  );
  if (!k || k.revokedAt) throw new HttpError(401, "Invalid or revoked API key", "invalid_api_key");
  // The key acts as the admin who made it; it stops working when they leave the workspace or stop being an admin.
  const [m] = await getDb(loadConfig().databaseUrl)
    .select({ role: member.role })
    .from(member)
    .where(and(eq(member.userId, k.createdBy), eq(member.organizationId, tenantId)));
  if (!m || (m.role !== "owner" && m.role !== "admin"))
    throw new HttpError(401, "The admin who made this key is no longer an admin here", "invalid_api_key");
  if (!k.scopes.includes(scope)) throw new HttpError(403, `This key does not have the ${scope} scope`, "scope");
  // The key works in its space only (General for keys made before spaces); an archived space's key stops.
  const [sp] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select({ id: spaces.id, archivedAt: spaces.archivedAt })
      .from(spaces)
      .where(and(eq(spaces.tenantId, tenantId), k.spaceId ? eq(spaces.id, k.spaceId) : eq(spaces.kind, "general"))),
  );
  if (!sp || sp.archivedAt) throw new HttpError(401, "This key's space was archived", "invalid_api_key");
  setRequestSpace(sp.id);
  const rate = takeRate(k.id, k.ratePerMinute);
  if (!rate.ok)
    throw Object.assign(new HttpError(429, `Rate limit: ${k.ratePerMinute} requests a minute`, "rate_limited"), {
      retryAfter: rate.retryAfter,
    });
  if (Date.now() - (lastTouched.get(k.id) ?? 0) > 60_000) {
    lastTouched.set(k.id, Date.now());
    await withTenant(db(), tenantId, (tx) =>
      tx
        .update(apiKeys)
        .set({ lastUsedAt: new Date() })
        .where(and(eq(apiKeys.tenantId, tenantId), eq(apiKeys.id, k.id))),
    );
  }
  return {
    tenantId,
    tenantName: "",
    userId: k.createdBy,
    email: `API key: ${k.name}`,
    name: k.name,
    role: "member",
    log: tenantLogger(tenantId),
    keyId: k.id,
    keyName: k.name,
    scopes: k.scopes,
  };
}

/** Route wrapper for /api/v1: OpenAI-style error bodies, Retry-After on 429, no caching. */
export function apiHandle<A extends unknown[]>(fn: (req: Request, ...a: A) => Promise<Response>) {
  // Its own space scope per request, limited by apiAuth() to the key's space (@inferazo/db spaces.ts).
  return (req: Request, ...a: A): Promise<Response> => runRequestScope(() => apiInScope(fn, req, ...a));
}

async function apiInScope<A extends unknown[]>(
  fn: (req: Request, ...a: A) => Promise<Response>,
  req: Request,
  ...a: A
): Promise<Response> {
  try {
    return await fn(req, ...a);
  } catch (e) {
    const { status, body } = errorPayload(e);
    const retry = (e as { retryAfter?: number }).retryAfter;
    return Response.json(
      {
        error: {
          message: body.error,
          type: status >= 500 ? "server_error" : "invalid_request_error",
          code: body.code ?? null,
        },
      },
      {
        status,
        headers: { "cache-control": "no-store", ...(retry ? { "retry-after": String(retry) } : {}) },
      },
    );
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Models and chat completions (OpenAI-compatible)

export async function apiModels(ctx: ApiContext): Promise<string[]> {
  const settings = await withTenant(db(), ctx.tenantId, (tx) => getSettings(tx, ctx.tenantId));
  if (loadConfig().mode === "saas") return [...new Set(saasModels())];
  const r = await withTenant(db(), ctx.tenantId, (tx) => resolveModel(tx, ctx.tenantId, settings, "ask"));
  return [r.model];
}

const MAX_MESSAGES = 60;
const MAX_CHARS = 64_000;

export interface CompletionBody {
  model?: unknown;
  messages?: unknown;
  max_tokens?: unknown;
  max_completion_tokens?: unknown;
  temperature?: unknown;
  stream?: unknown;
  /** Inferazo extension: answer from the workspace's documents, with numbered citations. */
  use_workspace_documents?: unknown;
}

function cleanMessages(v: unknown): ChatMessage[] {
  if (!Array.isArray(v) || v.length === 0) throw new HttpError(400, "messages must be a non-empty array");
  if (v.length > MAX_MESSAGES) throw new HttpError(400, `At most ${MAX_MESSAGES} messages`);
  let total = 0;
  const out: ChatMessage[] = v.map((m) => {
    const role = (m as { role?: unknown })?.role;
    if (role !== "system" && role !== "user" && role !== "assistant")
      throw new HttpError(400, "Each message needs a role of system, user or assistant");
    const c = (m as { content?: unknown }).content;
    const text =
      typeof c === "string"
        ? c
        : Array.isArray(c)
          ? c
              .filter((p) => (p as { type?: string })?.type === "text")
              .map((p) => String((p as { text?: unknown }).text ?? ""))
              .join("\n")
          : "";
    total += text.length;
    return { role, content: text } as ChatMessage;
  });
  if (total > MAX_CHARS) throw new HttpError(413, `Messages up to ${MAX_CHARS} characters in all`);
  return out;
}

/** Checks a request before a stream starts, so bad requests get a proper status instead of an error chunk. */
export async function validateCompletion(ctx: ApiContext, b: CompletionBody): Promise<void> {
  cleanMessages(b.messages);
  const asked = typeof b.model === "string" && b.model && b.model !== "default" ? b.model : undefined;
  if (asked && !(await apiModels(ctx)).includes(asked))
    throw new HttpError(404, `Unknown model ${asked}; GET /v1/models lists this workspace's models`, "model_not_found");
}

export interface Completion {
  id: string;
  model: string;
  content: string;
  citations: unknown[];
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number; cost_usd: number | null };
}

/**
 * One chat completion with the workspace's model (saas: one of the two ZDR models; on-prem: the Ask model).
 * onDelta streams the answer; with use_workspace_documents the answer is built from retrieved passages (the
 * last user message is the question) and carries citations.
 */
export async function chatCompletion(
  ctx: ApiContext,
  b: CompletionBody,
  onDelta?: (t: string) => void,
): Promise<Completion> {
  const msgs = cleanMessages(b.messages);
  const settings = await withTenant(db(), ctx.tenantId, (tx) => getSettings(tx, ctx.tenantId));
  assertTrialActive(settings);
  const useDocs = b.use_workspace_documents === true;
  if (!useDocs && !settings.allowGeneralChat)
    throw new HttpError(
      403,
      "Your workspace admin has turned off general chat; send use_workspace_documents: true",
      "general_chat_off",
    );
  const allowed = await apiModels(ctx);
  const asked = typeof b.model === "string" && b.model && b.model !== "default" ? b.model : undefined;
  if (asked && !allowed.includes(asked))
    throw new HttpError(404, `Unknown model ${asked}; GET /v1/models lists this workspace's models`, "model_not_found");
  const saas = loadConfig().mode === "saas";
  const resolved = await withTenant(db(), ctx.tenantId, (tx) =>
    resolveModel(tx, ctx.tenantId, saas && asked ? { ...settings, askModel: asked } : settings, "ask"),
  );
  const cap = saas ? 2000 : 4096;
  const maxTokens = Math.min(
    Math.max(1, Math.floor(Number(b.max_completion_tokens ?? b.max_tokens ?? 1200)) || 1200),
    cap,
  );
  const temperature = Number.isFinite(Number(b.temperature)) ? Math.min(Math.max(Number(b.temperature), 0), 2) : 0.3;

  const call = async (messages: ChatMessage[], opts: { maxTokens: number; temperature: number }) => {
    const req = { messages, ...opts, ...(onDelta && !useDocs ? { onDelta } : {}) };
    return chatWithUsage(
      {
        provider: resolved.provider,
        meter: PgSpendMeterFactory(),
        tenantId: ctx.tenantId,
        pricing: resolved.pricing,
        metered: resolved.metered,
        who: { userId: ctx.userId },
      },
      req,
    );
  };

  let content = "";
  let citations: unknown[] = [];
  let results: Awaited<ReturnType<typeof call>>[] = [];
  let kind = "general";
  if (useDocs) {
    const lastUser = [...msgs].reverse().find((m) => m.role === "user");
    if (!lastUser?.content.trim()) throw new HttpError(400, "The last user message is the question");
    const history = msgs.filter((m) => m !== lastUser && m.role !== "system");
    const out = await answer(
      "documents" as ChatMode,
      lastUser.content.trim(),
      history,
      {
        retrieve: async (q) => {
          const [qv] = await embedder().embed([q]);
          return qv ? await vectorStore().search(ctx.tenantId, qv, TOP_K) : [];
        },
        chat: (m, o) => call(m, o),
      },
      Math.min(maxTokens, 1200),
    );
    content = out.content;
    citations = out.citations;
    results = out.results;
    kind = out.kind;
    onDelta?.(content);
  } else {
    const r = await call(msgs, { maxTokens, temperature });
    content = r.text;
    results = [r];
  }

  const promptTokens = results.reduce((n, r) => n + r.usage.promptTokens, 0);
  const completionTokens = results.reduce((n, r) => n + r.usage.completionTokens, 0);
  const cost = results.some((r) => r.usage.costUsd != null)
    ? results.reduce((n, r) => n + (r.usage.costUsd ?? 0), 0)
    : null;
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const lastUser = [...msgs].reverse().find((m) => m.role === "user");
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "ask.question",
      targetType: "api_key",
      targetId: ctx.keyId,
      detail: { via: "api", key: ctx.keyName, answer: kind, citations: citations.length },
      promptText: settings.logPromptText ? (lastUser?.content ?? "").slice(0, 4000) : null,
    });
    for (const r of results) {
      await logActivity(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorEmail: ctx.email,
        action: "model.call",
        targetType: "api_key",
        targetId: ctx.keyId,
        detail: { use: "api", provider: r.provider ?? null },
        model: r.model,
        promptTokens: r.usage.promptTokens,
        completionTokens: r.usage.completionTokens,
        costUsd: r.usage.costUsd ?? 0,
      });
    }
  });
  return {
    id: `chatcmpl-${randomBytes(12).toString("hex")}`,
    model: results[0]?.model ?? resolved.model,
    content,
    citations,
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
      cost_usd: cost,
    },
  };
}

export function completionJson(c: Completion) {
  return {
    id: c.id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: c.model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: c.content, ...(c.citations.length ? { citations: c.citations } : {}) },
        finish_reason: "stop",
      },
    ],
    usage: c.usage,
    ...(c.citations.length ? { citations: c.citations } : {}),
  };
}

/** text/event-stream in OpenAI's chunk format, ending with data: [DONE]. */
export function completionStream(ctx: ApiContext, b: CompletionBody): Response {
  const enc = new TextEncoder();
  const id = `chatcmpl-${randomBytes(12).toString("hex")}`;
  const created = Math.floor(Date.now() / 1000);
  const stream = new ReadableStream({
    async start(ctrl) {
      const send = (o: unknown) => ctrl.enqueue(enc.encode(`data: ${JSON.stringify(o)}\n\n`));
      const chunk = (delta: Record<string, unknown>, finish: string | null, extra: Record<string, unknown> = {}) =>
        send({
          id,
          object: "chat.completion.chunk",
          created,
          model: "",
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...extra,
        });
      try {
        chunk({ role: "assistant" }, null);
        const c = await chatCompletion(ctx, b, (t) => chunk({ content: t }, null));
        chunk({}, "stop", {
          model: c.model,
          usage: c.usage,
          ...(c.citations.length ? { citations: c.citations } : {}),
        });
      } catch (e) {
        const { status, body } = errorPayload(e);
        send({ error: { message: body.error, code: body.code ?? null, status } });
      }
      ctrl.enqueue(enc.encode("data: [DONE]\n\n"));
      ctrl.close();
    },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" },
  });
}
