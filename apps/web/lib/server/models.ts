import { type ModelTarget, type ModelUse, modelChain, modelOptions, optionId, optionTarget } from "@inferazo/bots/web";
import { decryptSecret, loadConfig, trialModels } from "@inferazo/core";
import { modelSources, type Tx, type tenantSettings } from "@inferazo/db";
import {
  type ChatProvider,
  type ChatRequest,
  chatWithFallback,
  createLocalProvider,
  createOpenRouterProvider,
  type Pricing,
} from "@inferazo/models";
import { and, eq } from "drizzle-orm";
import { chatWithUsage, PgSpendMeterFactory } from "./ask-deps";
import { HttpError } from "./http";

export type Use = "ask" | "email" | "invoices" | "code" | "computers";

export interface ResolvedModel {
  provider: ChatProvider;
  model: string;
  sourceName: string;
  /** The model source row; null = the mode's own source (the trial's OpenRouter, or this server). */
  sourceId?: string | null;
  /** Metered sources (OpenRouter) go through the spend meter and the tenant's cap. */
  metered: boolean;
  pricing?: Pricing;
}

/** Models Inferazo Cloud may use: open models, served only by ZDR providers. */
export function saasModels(): string[] {
  return trialModels(loadConfig().openrouter);
}

const priceCache = new Map<string, { at: number; p: Pricing | undefined }>();

/** Per-token prices from OpenRouter's public model list, cached for an hour. Used only to size reservations. */
export async function openRouterPricing(baseUrl: string, model: string): Promise<Pricing | undefined> {
  const hit = priceCache.get(model);
  if (hit && Date.now() - hit.at < 3_600_000) return hit.p;
  let p: Pricing | undefined;
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, { signal: AbortSignal.timeout(5000) });
    if (res.ok) {
      const json = (await res.json()) as { data: { id: string; pricing?: { prompt?: string; completion?: string } }[] };
      const m = json.data.find((d) => d.id === model);
      if (m?.pricing) p = { prompt: Number(m.pricing.prompt ?? 0), completion: Number(m.pricing.completion ?? 0) };
    }
  } catch {
    p = undefined;
  }
  priceCache.set(model, { at: Date.now(), p });
  return p;
}

type Settings = typeof tenantSettings.$inferSelect;

export async function resolveModel(tx: Tx, tenantId: string, settings: Settings, use: Use): Promise<ResolvedModel> {
  const cfg = loadConfig();

  if (cfg.mode === "saas") {
    const key = cfg.openrouter.apiKey;
    if (!key) throw new HttpError(503, "The hosted model source is not configured", "no_model");
    const allowed = saasModels();
    const model =
      settings.askModel && allowed.includes(settings.askModel) ? settings.askModel : cfg.openrouter.defaultModel;
    return {
      provider: createOpenRouterProvider({ apiKey: key, baseUrl: cfg.openrouter.baseUrl, defaultModel: model }),
      model,
      sourceName: "OpenRouter (zero-retention providers only)",
      metered: true,
      pricing: await openRouterPricing(cfg.openrouter.baseUrl, model),
    };
  }

  // On-prem: the source chosen for this use, else the server's own local model.
  if (settings.askSourceId) {
    const [src] = await tx
      .select()
      .from(modelSources)
      .where(and(eq(modelSources.tenantId, tenantId), eq(modelSources.id, settings.askSourceId)));
    if (!src?.enabled) throw new HttpError(503, "The model source chosen for Ask is off or missing", "no_model");
    if (src.kind === "openrouter" && !src.allowedUses.includes(use)) {
      throw new HttpError(
        403,
        "OpenRouter is not allowed for this use. An admin can allow it in Model sources.",
        "cloud_not_allowed",
      );
    }
    const apiKey = src.apiKeyEnc ? decryptSecret(src.apiKeyEnc, cfg.appSecret) : undefined;
    const model = src.defaultModel ?? src.models[0];
    if (!model) throw new HttpError(503, "The chosen model source has no model selected", "no_model");
    if (src.kind === "openrouter") {
      if (!apiKey) throw new HttpError(503, "OpenRouter source has no key", "no_model");
      return {
        provider: createOpenRouterProvider({ apiKey, baseUrl: src.baseUrl, defaultModel: model }),
        model,
        sourceName: src.name,
        sourceId: src.id,
        metered: true,
        pricing: await openRouterPricing(src.baseUrl, model),
      };
    }
    return {
      provider: createLocalProvider({ baseUrl: src.baseUrl, apiKey, defaultModel: model }),
      model,
      sourceName: src.name,
      sourceId: src.id,
      metered: false,
    };
  }

  const lm = cfg.localModel;
  if (!lm.baseUrl || !lm.model) {
    throw new HttpError(503, "No local model is configured (LOCAL_MODEL_URL and LOCAL_MODEL_NAME)", "no_model");
  }
  return {
    provider: createLocalProvider({ baseUrl: lm.baseUrl, apiKey: lm.apiKey, defaultModel: lm.model }),
    model: lm.model,
    sourceName: "This server",
    metered: false,
  };
}

/** A chain target (packages/bots/src/model-chain.ts) as a provider Ask-style callers can use. */
export async function targetToResolved(t: ModelTarget): Promise<ResolvedModel> {
  const provider =
    t.kind === "openrouter"
      ? createOpenRouterProvider({ apiKey: t.apiKey ?? "", baseUrl: t.baseUrl, defaultModel: t.model })
      : createLocalProvider({ baseUrl: t.baseUrl, apiKey: t.apiKey, defaultModel: t.model });
  return {
    provider,
    model: t.model,
    sourceName: t.sourceName,
    sourceId: t.sourceId ?? null,
    metered: t.metered,
    pricing: t.metered ? await openRouterPricing(t.baseUrl, t.model) : undefined,
  };
}

function resolvedToTarget(r: ResolvedModel, baseUrl: string): ModelTarget {
  return {
    kind: r.provider.kind,
    baseUrl,
    model: r.model,
    metered: r.metered,
    sourceName: r.sourceName,
    sourceId: r.sourceId ?? null,
  };
}

/**
 * The models to try, in order, for one call of a use: the main model (or `pick`, the person's choice for this
 * message, which must be one of the use's options), then the admin's backups for the use. On-prem a cloud source is
 * only ever in the list when an admin allowed it for the use.
 */
export async function resolveModelChain(
  tx: Tx,
  tenantId: string,
  settings: Settings,
  use: Use,
  pick?: string | null,
): Promise<ResolvedModel[]> {
  const cfg = loadConfig();
  let primary: ResolvedModel;
  if (pick) {
    const t = await optionTarget(tx, cfg, tenantId, use as ModelUse, pick);
    if (!t) throw new HttpError(400, "That model is not available here. Pick another one.", "model_not_allowed");
    primary = await targetToResolved(t);
  } else {
    primary = await resolveModel(tx, tenantId, settings, use);
  }
  // The key and address of the main model stay in its provider; the chain only needs its identity to skip repeats.
  const chain = await modelChain(tx, cfg, tenantId, use as ModelUse, resolvedToTarget(primary, ""));
  return [primary, ...(await Promise.all(chain.slice(1).map(targetToResolved)))];
}

/** The models a person may pick for a message in this use, and which one is used when they pick none. */
export async function pickableModels(tx: Tx, tenantId: string, settings: Settings, use: Use) {
  const cfg = loadConfig();
  const options = await modelOptions(tx, cfg, tenantId, use as ModelUse);
  let current: string | null = null;
  try {
    const r = await resolveModel(tx, tenantId, settings, use);
    current = optionId(r.sourceId ?? null, r.model);
  } catch {
    current = null;
  }
  return { options, current };
}

/** One call through a chain: each model in turn (metered when it is OpenRouter) until one answers. */
export async function callChain(
  tenantId: string,
  chain: ResolvedModel[],
  req: ChatRequest,
  who?: { userId?: string | null; botId?: string | null },
) {
  return chatWithFallback(
    chain,
    (r) =>
      chatWithUsage(
        {
          provider: r.provider,
          meter: PgSpendMeterFactory(),
          tenantId,
          pricing: r.pricing,
          metered: r.metered,
          ...(who ? { who } : {}),
        },
        req,
      ),
    { describe: (r) => ({ model: r.model, source: r.sourceName }), signal: req.signal },
  );
}
