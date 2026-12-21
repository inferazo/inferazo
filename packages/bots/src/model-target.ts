import { type AppConfig, decryptSecret, trialModels } from "@inferazo/core";
import { modelSources, type Tx, tenantSettings } from "@inferazo/db";
import type { Pricing } from "@inferazo/models";
import { and, eq } from "drizzle-orm";
import { saasApprovalModels } from "./approval-rules";
import type { Bot } from "./service";

/** Where a bot's model calls go. The runner never sees any of this; the broker forwards to it. */
export interface ModelTarget {
  kind: "openrouter" | "local";
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** OpenRouter: metered against the tenant's spend cap. */
  metered: boolean;
  sourceName: string;
  pricing?: Pricing;
  /** The model source row (on-prem); null/undefined = the mode's own source. Names the option (model-chain.ts). */
  sourceId?: string | null;
}

export class ModelUnavailableError extends Error {}

/**
 * Same rules as Ask (apps/web/lib/server/models.ts), for the use "bots" (or "scribe"):
 * saas  -> OpenRouter with the two allowed open models, ZDR routing, metered.
 * onprem-> the bot's model source (OpenRouter only if an admin allowed it for "bots"), else this
 *          server's own model (LOCAL_MODEL_URL).
 */
export async function resolveBotModel(
  tx: Tx,
  cfg: AppConfig,
  tenantId: string,
  bot: Pick<Bot, "model" | "modelSourceId">,
  use: "bots" | "scribe" = "bots",
): Promise<ModelTarget> {
  if (cfg.mode === "saas") {
    if (!cfg.openrouter.apiKey) throw new ModelUnavailableError("The hosted model source is not configured");
    const allowed = trialModels(cfg.openrouter);
    const model = bot.model && allowed.includes(bot.model) ? bot.model : cfg.openrouter.defaultModel;
    return {
      kind: "openrouter",
      baseUrl: cfg.openrouter.baseUrl,
      apiKey: cfg.openrouter.apiKey,
      model,
      metered: true,
      sourceName: "OpenRouter (zero-retention providers only)",
    };
  }
  if (bot.modelSourceId) {
    const [src] = await tx
      .select()
      .from(modelSources)
      .where(and(eq(modelSources.tenantId, tenantId), eq(modelSources.id, bot.modelSourceId)));
    if (!src?.enabled) throw new ModelUnavailableError("The bot's model source is off or missing");
    if (src.kind === "openrouter" && !src.allowedUses.includes(use))
      throw new ModelUnavailableError(`OpenRouter is not allowed for ${use}. An admin can allow it in Model sources.`);
    const apiKey = src.apiKeyEnc ? decryptSecret(src.apiKeyEnc, cfg.appSecret) : undefined;
    const model = bot.model ?? src.defaultModel ?? src.models[0];
    if (!model) throw new ModelUnavailableError("The bot's model source has no model selected");
    return {
      kind: src.kind === "openrouter" ? "openrouter" : "local",
      baseUrl: src.baseUrl,
      apiKey,
      model,
      metered: src.kind === "openrouter",
      sourceName: src.name,
      sourceId: src.id,
    };
  }
  const lm = cfg.localModel;
  if (!lm.baseUrl || !lm.model) throw new ModelUnavailableError("No local model is configured");
  return {
    kind: "local",
    baseUrl: lm.baseUrl,
    apiKey: lm.apiKey,
    model: bot.model ?? lm.model,
    metered: false,
    sourceName: "This server",
  };
}

/**
 * The approval model (Auto-review): chosen in Model sources. saas -> a small open model through OpenRouter with ZDR
 * routing, metered; onprem -> the chosen model source (OpenRouter only if an admin allowed it for "approvals"), else
 * this server's own model.
 */
export async function resolveApprovalModel(tx: Tx, cfg: AppConfig, tenantId: string): Promise<ModelTarget> {
  const [s] = await tx
    .select({ model: tenantSettings.approvalModel, sourceId: tenantSettings.approvalSourceId })
    .from(tenantSettings)
    .where(eq(tenantSettings.tenantId, tenantId));
  if (cfg.mode === "saas") {
    if (!cfg.openrouter.apiKey) throw new ModelUnavailableError("The hosted model source is not configured");
    const allowed = saasApprovalModels(cfg);
    return {
      kind: "openrouter",
      baseUrl: cfg.openrouter.baseUrl,
      apiKey: cfg.openrouter.apiKey,
      model: s?.model && allowed.includes(s.model) ? s.model : allowed[0]!,
      metered: true,
      sourceName: "OpenRouter (zero-retention providers only)",
    };
  }
  if (s?.sourceId) {
    const [src] = await tx
      .select()
      .from(modelSources)
      .where(and(eq(modelSources.tenantId, tenantId), eq(modelSources.id, s.sourceId)));
    if (!src?.enabled) throw new ModelUnavailableError("The approval model's source is off or missing");
    if (src.kind === "openrouter" && !src.allowedUses.includes("approvals"))
      throw new ModelUnavailableError(
        "OpenRouter is not allowed for approvals. An admin can allow it in Model sources.",
      );
    const model = s.model ?? src.defaultModel ?? src.models[0];
    if (!model) throw new ModelUnavailableError("The approval model's source has no model selected");
    return {
      kind: src.kind === "openrouter" ? "openrouter" : "local",
      baseUrl: src.baseUrl,
      apiKey: src.apiKeyEnc ? decryptSecret(src.apiKeyEnc, cfg.appSecret) : undefined,
      model,
      metered: src.kind === "openrouter",
      sourceName: src.name,
      sourceId: src.id,
    };
  }
  const lm = cfg.localModel;
  if (!lm.baseUrl || !lm.model) throw new ModelUnavailableError("No local model is configured");
  return {
    kind: "local",
    baseUrl: lm.baseUrl,
    apiKey: lm.apiKey,
    model: lm.model,
    metered: false,
    sourceName: "This server",
  };
}
