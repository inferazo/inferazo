import { call, type FetchLike, MediaProviderError } from "./http";

/**
 * Inferazo Cloud's media models, and speech through OpenRouter (saas only). Pictures and clips go through kie.ai
 * (kie.ts). Owner decisions, 17 Dec 2026: the trial may make real media so people can try every tab ("it's a trial,
 * it's supposed to show every functionality"), with open models as much as possible. On an install (onprem) media is
 * made only by the office's own open models, and `assertTrialMedia` refuses anything else.
 *
 * Speech request, checked 17 Dec 2026: POST /api/v1/audio/speech {model, input, voice, response_format: mp3|pcm,
 * speed, provider}; the response is the raw audio, with the generation id in X-Generation-Id and no cost in the body.
 * https://openrouter.ai/docs/guides/overview/multimodal/tts.md
 *
 * Model choice, 17 Dec 2026 (owner: open models as much as possible):
 * - Pictures: kie.ai z-image (Tongyi-MAI Z-Image-Turbo; https://huggingface.co/Tongyi-MAI/Z-Image-Turbo shows
 *   "License: apache-2.0", read 17 Dec 2026), ~$0.004 a picture. The same open model an install runs. See kie.ts.
 * - Speech: Kokoro 82M through OpenRouter (Apache-2.0, open weights, same model as the install default), DeepInfra
 *   $0.99 / M characters, Together $4 / M; both are on OpenRouter's zero-data-retention list. kie.ai has no open
 *   text-to-speech model, so speech stays here.
 * - Video: kie.ai ltx/2-5-fast-text-to-video (Lightricks LTX 2.5). Open weights, but NOT an OSI licence:
 *   https://huggingface.co/Lightricks/LTX-2.5 is under the "LTX-2.x Community License Agreement" (free, including
 *   commercial use, for entities under $10M annual revenue; a paid licence above that; see
 *   https://github.com/Lightricks/LTX-2/blob/main/LICENSE-2, read 17 Dec 2026). ~$0.054/s at 720p; 6 s minimum.
 *   Replaces Gemini Omni 1.2 Flash (closed, not zero-data-retention, ~$0.07/s).
 * - DO NOT USE for the product: FLUX 3 Klein (needs a commercial licence), Qwen Image 2.1 (non-commercial).
 */

export type TrialKind = "image" | "speech" | "video";

export interface TrialModel {
  id: string;
  /** Who serves it in the trial. */
  provider: "openrouter" | "kie";
  name: string;
  /** Open weights with a licence that allows commercial use (the same model can run on an install). */
  open: boolean;
  licence: string;
  /** Route only to zero-data-retention providers (OpenRouter `provider.zdr`). */
  zdr: boolean;
  /** What to reserve against the spend cap before the call (USD); settled to the real cost afterwards. */
  estimateUsd: (units: number) => number;
}

export const TRIAL_MODELS: Record<TrialKind, TrialModel> = {
  image: {
    id: "z-image",
    provider: "kie",
    name: "Z-Image Turbo",
    open: true,
    licence: "Apache-2.0",
    zdr: false,
    // 0.8 kie credits (~$0.004) a picture, rounded up
    estimateUsd: (n) => 0.005 * n,
  },
  speech: {
    id: "hexgrad/kokoro-82m",
    provider: "openrouter",
    name: "Kokoro 82M",
    open: true,
    licence: "Apache-2.0",
    zdr: true,
    // per character at the dearer provider (Together, $4 / M) so spend is never under-counted, plus a floor
    estimateUsd: (chars) => 0.0005 + chars * 0.000004,
  },
  video: {
    id: "ltx/2-5-fast-text-to-video",
    provider: "kie",
    name: "LTX 2.5 Fast",
    open: true,
    licence: "Lightricks' LTX-2.x community licence (free under $10M yearly revenue; not an OSI licence)",
    zdr: false,
    // 10.8 kie credits (~$0.054) a second at 720p, rounded up
    estimateUsd: (seconds) => 0.055 * seconds,
  },
};

/** Model overrides from env (TRIAL_IMAGE_MODEL etc.); a model not in TRIAL_MODELS keeps the default's metadata. */
export function trialModel(kind: TrialKind, env: Record<string, string | undefined> = process.env): TrialModel {
  const base = TRIAL_MODELS[kind];
  const key = { image: "TRIAL_IMAGE_MODEL", speech: "TRIAL_SPEECH_MODEL", video: "TRIAL_VIDEO_MODEL" }[kind];
  const id = env[key]?.trim();
  if (!id || id === base.id) return base;
  // Unknown overrides are treated as closed and not zero-data-retention until someone checks them.
  return { ...base, id, name: id.split("/").pop() ?? id, open: false, licence: "unknown", zdr: false };
}

export class ClosedModelError extends Error {
  constructor(model: string) {
    super(
      `On an install, media is made only by the office's own models; ${model} through a hosted service is refused.`,
    );
    this.name = "ClosedModelError";
  }
}

/** The guard: hosted media generation (OpenRouter or kie.ai) happens only on Inferazo Cloud. */
export function assertTrialMedia(mode: string, model: TrialModel): void {
  if (mode !== "saas") throw new ClosedModelError(model.id);
}

export interface OrEndpoint {
  /** e.g. https://openrouter.ai/api/v1 */
  baseUrl: string;
  apiKey: string;
  mode: string;
  fetch?: FetchLike;
  /** Video polling interval (ms). */
  pollMs?: number;
}

export interface OrResult {
  bytes: Uint8Array;
  mime: string;
  /** USD from OpenRouter's usage, or null when the endpoint reports none. */
  costUsd: number | null;
  generationId: string | null;
}

function routing(m: TrialModel) {
  return m.zdr ? { zdr: true, data_collection: "deny" } : undefined;
}

export async function orSpeech(
  e: OrEndpoint,
  m: TrialModel,
  text: string,
  voice: string,
  speed: number,
): Promise<OrResult> {
  assertTrialMedia(e.mode, m);
  const r = await call({ baseUrl: e.baseUrl, apiKey: e.apiKey, fetch: e.fetch }, "/audio/speech", {
    method: "POST",
    headers: { "content-type": "application/json" },
    timeoutMs: 120_000,
    body: JSON.stringify({ model: m.id, input: text, voice, speed, response_format: "mp3", provider: routing(m) }),
  });
  const bytes = new Uint8Array(await r.arrayBuffer());
  if (bytes.length === 0) throw new MediaProviderError("OpenRouter returned no audio");
  return { bytes, mime: "audio/mpeg", costUsd: null, generationId: r.headers.get("x-generation-id") };
}
