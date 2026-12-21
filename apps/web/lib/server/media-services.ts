import { loadConfig } from "@inferazo/core";
import { withTenant } from "@inferazo/db";
import {
  createImageProvider,
  type ImageProvider,
  type ImageProviderKind,
  OpenAISpeech,
  type Workflow,
} from "@inferazo/media";
import type { TenantContext } from "./context";
import { getFeature, getFeatureSecrets, runsHere, setFeature } from "./features";
import { HttpError } from "./http";
import { db } from "./services";

/**
 * Where pictures, clips and speech are made. On-prem an admin points each area at a service on the office's own
 * server (URL + optional key, sealed). In saas tenants never type URLs: the area is off (demo state) unless the
 * operator switched it on with MEDIA_IN_SAAS / VOICE_IN_SAAS and set the service in env (a ZDR provider; none
 * exists today for images or speech on OpenRouter).
 */
export type Area = "images" | "video" | "speech";
export type ServiceKind = ImageProviderKind | "openai-speech";

export interface ServiceConfig {
  kind: ServiceKind;
  url: string;
  /** Speech only: the service can clone a voice from a sample (Qwen3-TTS, Chatterbox, CosyVoice wrappers). */
  cloning?: boolean;
  /** ComfyUI only: the admin's own API-format workflows per catalog model id. */
  workflows?: Record<string, Workflow>;
}

export interface MediaFeatureConfig extends Record<string, unknown> {
  images?: ServiceConfig;
  video?: ServiceConfig;
  /** Pictures of named real people; off by default. */
  realPeople?: boolean;
}
export interface VoiceFeatureConfig extends Record<string, unknown> {
  speech?: ServiceConfig;
}

const featureOf = (a: Area) => (a === "speech" ? "voice" : "media");

function saasService(a: Area, env = process.env): { cfg: ServiceConfig; key?: string } | null {
  const pre = a === "images" ? "MEDIA_SAAS_IMAGES" : a === "video" ? "MEDIA_SAAS_VIDEO" : "VOICE_SAAS";
  const url = env[`${pre}_URL`];
  if (!url) return null;
  const kind = (env[`${pre}_KIND`] ?? (a === "speech" ? "openai-speech" : "openai")) as ServiceKind;
  return { cfg: { kind, url, cloning: env[`${pre}_CLONING`] === "1" }, key: env[`${pre}_KEY`] || undefined };
}

/** The service for an area, or null when none is set. */
export async function serviceFor(ctx: TenantContext, a: Area): Promise<{ cfg: ServiceConfig; key?: string } | null> {
  if (!runsHere(featureOf(a))) return null;
  if (loadConfig().mode === "saas") return saasService(a);
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const f = await getFeature<MediaFeatureConfig & VoiceFeatureConfig>(tx, ctx.tenantId, featureOf(a));
    const cfg = f.config[a] as ServiceConfig | undefined;
    if (!cfg?.url) return null;
    const secrets = f.hasSecrets ? await getFeatureSecrets(tx, ctx.tenantId, featureOf(a)) : null;
    return { cfg, key: secrets?.[a] || undefined };
  });
}

export function imageProvider(s: { cfg: ServiceConfig; key?: string }): ImageProvider {
  if (s.cfg.kind !== "openai" && s.cfg.kind !== "comfyui") throw new HttpError(409, "Not a picture service");
  return createImageProvider(s.cfg.kind, { baseUrl: s.cfg.url, apiKey: s.key }, s.cfg.workflows);
}

export function speechProvider(s: { cfg: ServiceConfig; key?: string }): OpenAISpeech {
  return new OpenAISpeech({ baseUrl: s.cfg.url, apiKey: s.key });
}

export function editingSupported(cfg: ServiceConfig): boolean {
  if (cfg.kind === "openai") return true;
  return Object.values(cfg.workflows ?? {}).some((w) => JSON.stringify(w).includes("{{image}}"));
}

const KINDS: Record<Area, ServiceKind[]> = {
  images: ["openai", "comfyui"],
  video: ["openai", "comfyui"],
  speech: ["openai-speech"],
};

export interface ServiceInput {
  kind?: unknown;
  url?: unknown;
  apiKey?: unknown;
  cloning?: unknown;
  workflows?: unknown;
}

/** Validate an admin's service settings (on-prem only). null clears the area. */
export function parseService(a: Area, v: ServiceInput | null): { cfg: ServiceConfig | null; key?: string | null } {
  if (v === null) return { cfg: null, key: null };
  const kind = String(v.kind ?? "") as ServiceKind;
  if (!KINDS[a].includes(kind)) throw new HttpError(400, `kind must be one of ${KINDS[a].join(", ")}`);
  let u: URL;
  try {
    u = new URL(String(v.url ?? ""));
  } catch {
    throw new HttpError(400, "url must be an http(s) address on the office network");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new HttpError(400, "url must be http or https");
  if (u.username || u.password) throw new HttpError(400, "Put the key in the key field, not the address");
  let workflows: Record<string, Workflow> | undefined;
  if (v.workflows !== undefined && v.workflows !== null) {
    if (typeof v.workflows !== "object" || Array.isArray(v.workflows))
      throw new HttpError(400, "workflows must be an object");
    if (JSON.stringify(v.workflows).length > 200_000) throw new HttpError(400, "workflows are too large");
    workflows = v.workflows as Record<string, Workflow>;
  }
  const cfg: ServiceConfig = { kind, url: u.toString().replace(/\/+$/, "") };
  if (a === "speech") cfg.cloning = v.cloning === true;
  if (workflows && kind === "comfyui") cfg.workflows = workflows;
  const key =
    v.apiKey === undefined ? undefined : v.apiKey === null || v.apiKey === "" ? null : String(v.apiKey).slice(0, 500);
  return { cfg, key };
}

/** Save one feature's areas; keys are merged into the sealed secrets (undefined keeps, null clears). */
export async function saveServices(
  ctx: TenantContext,
  feature: "media" | "voice",
  areas: Partial<Record<Area, { cfg: ServiceConfig | null; key?: string | null }>>,
  extra: Record<string, unknown> = {},
): Promise<void> {
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const cur = await getFeature<Record<string, unknown>>(tx, ctx.tenantId, feature);
    const secrets = { ...((cur.hasSecrets ? await getFeatureSecrets(tx, ctx.tenantId, feature) : null) ?? {}) };
    const config: Record<string, unknown> = { ...extra };
    let secretsChanged = false;
    for (const [a, v] of Object.entries(areas) as [Area, { cfg: ServiceConfig | null; key?: string | null }][]) {
      config[a] = v.cfg;
      if (v.cfg === null || v.key === null) {
        if (a in secrets) secretsChanged = true;
        delete secrets[a];
      } else if (typeof v.key === "string") {
        secrets[a] = v.key;
        secretsChanged = true;
      }
    }
    await setFeature(
      tx,
      ctx.tenantId,
      feature,
      config,
      ctx.userId,
      secretsChanged ? (Object.keys(secrets).length ? secrets : null) : undefined,
    );
  });
}

/** What the settings page shows: kind, URL, whether a key is stored; never the key. */
export function publicService(cfg: ServiceConfig | null | undefined, hasKey: boolean) {
  if (!cfg) return null;
  return {
    kind: cfg.kind,
    url: cfg.url,
    cloning: cfg.cloning ?? false,
    workflows: cfg.workflows ? Object.keys(cfg.workflows) : [],
    hasKey,
  };
}
