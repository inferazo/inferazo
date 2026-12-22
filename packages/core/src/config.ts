/**
 * One codebase, two shapes:
 * - saas:   public sign-up, 7-day trials, OpenRouter (ZDR providers only), a hard spend cap per tenant.
 * - onprem: one tenant, invite-only after the first admin, local OpenAI-compatible model URL;
 *           OpenRouter is off unless an admin adds it and allows it use by use.
 */
export type InferazoMode = "saas" | "onprem";

export interface AppConfig {
  mode: InferazoMode;
  appUrl: string;
  databaseUrl: string;
  qdrantUrl: string;
  qdrantApiKey?: string;
  qdrantCollection: string;
  embedderUrl: string;
  embeddingModel: string;
  embeddingDim: number;
  parserUrl: string;
  storageDir: string;
  appSecret: string;
  trialDays: number;
  trialSpendCapUsd: number;
  openrouter: {
    apiKey?: string;
    baseUrl: string;
    defaultModel: string;
    altModel: string;
    /**
     * More open models offered in the trial's model picker and backups, never the default
     * (OPENROUTER_EXTRA_MODELS, comma-separated; "none" offers none). Each must have zero-data-retention endpoints on
     * OpenRouter. Default: Mistral 5 Nano (docs/DECISIONS.md "Mistral 5 Nano").
     */
    extraModels: string[];
    /** The small open model that reviews bots' risky actions in Auto-review (approval-rules.ts); default altModel. */
    approvalModel?: string;
  };
  localModel: { baseUrl?: string; apiKey?: string; model?: string };
  mail: { transport: "log" | "outbox" | "smtp"; smtpUrl?: string; from: string };
}

function env(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v === undefined || v === "") {
    if (fallback !== undefined) return fallback;
    throw new Error(`Missing required environment variable ${name}`);
  }
  return v;
}

/** The trial's extra models when OPENROUTER_EXTRA_MODELS is not set. */
// DeepSeek V4.1 Flash 1214 (14 Dec 2026, MIT weights, 552B MoE, 8B/16B active, 1M context): added 21 Dec 2026.
// OpenRouter list price $0.034 in / $0.60 out per million tokens (Qwen4 35B-A3B is the default); about 60 ZDR
// endpoints, all with tool calls. Not yet measured on our own answers.
// Kimi K3.1 Pro, Gemma 4 31B and Mistral 5 Flash added the same day. Live check 21 Dec 2026 from the server, ZDR
// routing forced, one plain question + one add_task tool call each: all 7 hosted models answered correctly and
// made the right tool call. Cost of that pair: DeepSeek $0.00005, Gemma 4 31B $0.00004, Mistral 5 Flash $0.00009,
// Kimi K3.1 Pro $0.00355 (list $0.23 in / $8.99 out per M: about 70x DeepSeek, so it eats a spend cap fastest).
// There is no "Kimi K3 Pro" on OpenRouter; K3.1 Pro is the Pro model. Plain Kimi K3 added too (same test: right
// answer and tool call, $0.00503; list $0.19 in / $15.90 out per M, the dearest output of all).
export const DEFAULT_EXTRA_MODELS =
  "mistralai/mistral-5-nano, deepseek/deepseek-v4.1-flash-1214, google/gemma-4-31b-it, mistralai/mistral-5-flash, moonshotai/kimi-k3.1-pro, moonshotai/kimi-k3";

/** "a/b, c/d" -> ["a/b", "c/d"]; "none" or "" -> []. */
export function parseModelList(v: string): string[] {
  if (v.trim().toLowerCase() === "none") return [];
  return [
    ...new Set(
      v
        .split(",")
        .map((s) => s.trim())
        .filter((s) => /^[\w.-]+\/[\w.:-]+$/.test(s)),
    ),
  ];
}

/** Every chat model Inferazo Cloud may call, default first: default, alternative, then the extra ones. */
export function trialModels(o: Pick<AppConfig["openrouter"], "defaultModel" | "altModel" | "extraModels">): string[] {
  return [...new Set([o.defaultModel, o.altModel, ...(o.extraModels ?? [])])];
}

export function parseMode(v: string | undefined): InferazoMode {
  if (v === undefined || v === "" || v === "onprem") return "onprem";
  if (v === "saas") return "saas";
  throw new Error(`INFERAZO_MODE must be "saas" or "onprem", got "${v}"`);
}

let cached: AppConfig | undefined;

export function loadConfig(): AppConfig {
  if (cached) return cached;
  const mode = parseMode(process.env.INFERAZO_MODE);
  const transport = env("MAIL_TRANSPORT", "log");
  if (transport !== "log" && transport !== "outbox" && transport !== "smtp") {
    throw new Error(`MAIL_TRANSPORT must be log, outbox or smtp, got "${transport}"`);
  }
  cached = {
    mode,
    appUrl: env("APP_URL", "http://localhost:3000"),
    databaseUrl: env("DATABASE_URL", "postgres://inferazo_app:inferazo_app@localhost:5432/inferazo"),
    qdrantUrl: env("QDRANT_URL", "http://localhost:6333"),
    qdrantApiKey: process.env.QDRANT_API_KEY || undefined,
    qdrantCollection: env("QDRANT_COLLECTION", "chunks"),
    embedderUrl: env("EMBEDDER_URL", "http://localhost:8091"),
    embeddingModel: env("EMBEDDING_MODEL", "BAAI/bge-base-en-v1.5"),
    embeddingDim: Number(env("EMBEDDING_DIM", "768")),
    parserUrl: env("PARSER_URL", "http://localhost:8090"),
    storageDir: env("STORAGE_DIR", "./.data/files"),
    appSecret: env("APP_SECRET", mode === "saas" ? undefined : "dev-only-change-me-dev-only-change-me"),
    trialDays: Number(env("TRIAL_DAYS", "7")),
    trialSpendCapUsd: Number(env("TRIAL_SPEND_CAP_USD", "2")),
    openrouter: {
      apiKey: process.env.OPENROUTER_API_KEY || undefined,
      baseUrl: env("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1"),
      defaultModel: env("OPENROUTER_DEFAULT_MODEL", "qwen/qwen4-35b-a3b"),
      altModel: env("OPENROUTER_ALT_MODEL", "google/gemma-4-26b-a4b-it"),
      extraModels: parseModelList(process.env.OPENROUTER_EXTRA_MODELS ?? DEFAULT_EXTRA_MODELS),
      approvalModel: process.env.OPENROUTER_APPROVAL_MODEL || undefined,
    },
    localModel: {
      baseUrl: process.env.LOCAL_MODEL_URL || undefined,
      apiKey: process.env.LOCAL_MODEL_API_KEY || undefined,
      model: process.env.LOCAL_MODEL_NAME || undefined,
    },
    mail: {
      transport,
      smtpUrl: process.env.SMTP_URL || undefined,
      from: env("MAIL_FROM", "Inferazo <no-reply@localhost>"),
    },
  };
  return cached;
}

/** For tests only. */
export function resetConfigCache(): void {
  cached = undefined;
}
