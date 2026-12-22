import { type AppConfig, decryptSecret, staysOnNetwork, trialModels } from "@inferazo/core";
import { modelSources, type Tx, tenantSettings } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { saasApprovalModels } from "./approval-rules";
import type { ModelTarget } from "./model-target";

/**
 * Backup models, the per-message model picker and the checker model share one idea: a "model option" is one model
 * of one source that a use is allowed to call. Options are listed per use with the same rules as the main model:
 *  saas  -> the trial's open models through OpenRouter (ZDR), nothing else;
 *  onprem-> this server's own model, each switched-on local source's models, and an OpenRouter source's models only
 *           when an admin allowed that source for the use. So on-prem never falls back to (or lets a person pick) a
 *           cloud model for a use it was not allowed for.
 * An option id is "<sourceId>::<model>", with "builtin" for the mode's own source.
 */

export const MODEL_USES = ["ask", "code", "email", "invoices", "approvals", "computers", "bots"] as const;
export type ModelUse = (typeof MODEL_USES)[number];
export const MAX_FALLBACKS = 3;

export interface ModelOption {
  id: string;
  sourceId: string | null;
  sourceName: string;
  model: string;
  /** True when text stays on this server or the office network. */
  local: boolean;
}

export const optionId = (sourceId: string | null | undefined, model: string) => `${sourceId ?? "builtin"}::${model}`;

export function isModelUse(v: unknown): v is ModelUse {
  return typeof v === "string" && (MODEL_USES as readonly string[]).includes(v);
}

/** The trial's models for a use. */
export function saasModelsFor(cfg: Pick<AppConfig, "openrouter">, use: ModelUse): string[] {
  const o = cfg.openrouter;
  return use === "approvals" ? saasApprovalModels(cfg) : trialModels(o);
}

/** Every model the use may call, in a stable order (built-in first). Disabled sources are left out. */
export async function modelOptions(tx: Tx, cfg: AppConfig, tenantId: string, use: ModelUse): Promise<ModelOption[]> {
  if (cfg.mode === "saas") {
    if (!cfg.openrouter.apiKey) return [];
    return saasModelsFor(cfg, use).map((m) => ({
      id: optionId(null, m),
      sourceId: null,
      sourceName: "OpenRouter (zero-retention providers only)",
      model: m,
      local: false,
    }));
  }
  const out: ModelOption[] = [];
  const lm = cfg.localModel;
  if (lm.baseUrl && lm.model)
    out.push({
      id: optionId(null, lm.model),
      sourceId: null,
      sourceName: "This server",
      model: lm.model,
      local: staysOnNetwork(lm.baseUrl),
    });
  const rows = await tx.select().from(modelSources).where(eq(modelSources.tenantId, tenantId));
  rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  for (const s of rows) {
    if (!s.enabled) continue;
    if (s.kind === "openrouter" && !s.allowedUses.includes(use)) continue;
    const models = [...new Set([s.defaultModel, ...s.models].filter((m): m is string => Boolean(m)))];
    for (const m of models)
      out.push({
        id: optionId(s.id, m),
        sourceId: s.id,
        sourceName: s.name,
        model: m,
        local: s.kind !== "openrouter" && staysOnNetwork(s.baseUrl),
      });
  }
  return out;
}

/** The ModelTarget for one option (with the source's key). null when the option is no longer allowed. */
export async function optionTarget(
  tx: Tx,
  cfg: AppConfig,
  tenantId: string,
  use: ModelUse,
  id: string,
): Promise<ModelTarget | null> {
  const opt = (await modelOptions(tx, cfg, tenantId, use)).find((o) => o.id === id);
  if (!opt) return null;
  if (cfg.mode === "saas") {
    return {
      kind: "openrouter",
      baseUrl: cfg.openrouter.baseUrl,
      apiKey: cfg.openrouter.apiKey,
      model: opt.model,
      metered: true,
      sourceName: opt.sourceName,
      sourceId: null,
    };
  }
  if (opt.sourceId === null) {
    return {
      kind: "local",
      baseUrl: cfg.localModel.baseUrl as string,
      apiKey: cfg.localModel.apiKey,
      model: opt.model,
      metered: false,
      sourceName: "This server",
      sourceId: null,
    };
  }
  const [src] = await tx
    .select()
    .from(modelSources)
    .where(and(eq(modelSources.tenantId, tenantId), eq(modelSources.id, opt.sourceId)));
  if (!src) return null;
  return {
    kind: src.kind === "openrouter" ? "openrouter" : "local",
    baseUrl: src.baseUrl,
    apiKey: src.apiKeyEnc ? decryptSecret(src.apiKeyEnc, cfg.appSecret) : undefined,
    model: opt.model,
    metered: src.kind === "openrouter",
    sourceName: src.name,
    sourceId: src.id,
  };
}

/** The backup list an admin saved for a use (option ids, in order). */
export async function savedFallbacks(tx: Tx, tenantId: string, use: ModelUse): Promise<string[]> {
  const [s] = await tx
    .select({ f: tenantSettings.modelFallbacks })
    .from(tenantSettings)
    .where(eq(tenantSettings.tenantId, tenantId));
  const list = s?.f?.[use];
  return Array.isArray(list) ? list.filter((x) => typeof x === "string").slice(0, MAX_FALLBACKS) : [];
}

/**
 * The ordered list of models to try for one call: the main one (or the person's pick for this message), then the
 * admin's backups for the use that are still allowed, without repeats. A pick that the use does not allow is refused
 * by the caller before this (pickAllowed).
 */
export async function modelChain(
  tx: Tx,
  cfg: AppConfig,
  tenantId: string,
  use: ModelUse,
  primary: ModelTarget,
  /** Backups tried before the admin's list for the use (a bot's own backup model, already checked by the caller). */
  first: string[] = [],
): Promise<ModelTarget[]> {
  const chain = [primary];
  const seen = new Set([optionId(primary.sourceId ?? null, primary.model)]);
  for (const id of [...first, ...(await savedFallbacks(tx, tenantId, use))]) {
    if (seen.has(id)) continue;
    const t = await optionTarget(tx, cfg, tenantId, use, id);
    if (!t) continue;
    seen.add(id);
    chain.push(t);
  }
  return chain;
}

/** Checks a list of option ids an admin wants to save for a use: known, allowed, no repeats, at most 3. */
export async function checkFallbackList(
  tx: Tx,
  cfg: AppConfig,
  tenantId: string,
  use: ModelUse,
  ids: unknown,
): Promise<string[]> {
  if (!Array.isArray(ids)) throw new Error("Backups must be a list");
  if (ids.length > MAX_FALLBACKS) throw new Error(`At most ${MAX_FALLBACKS} backup models per use`);
  const allowed = new Set((await modelOptions(tx, cfg, tenantId, use)).map((o) => o.id));
  const out: string[] = [];
  for (const id of ids) {
    if (typeof id !== "string" || !allowed.has(id))
      throw new Error("A backup model is not allowed for this use (on-prem, OpenRouter must be allowed for it first)");
    if (!out.includes(id)) out.push(id);
  }
  return out;
}
