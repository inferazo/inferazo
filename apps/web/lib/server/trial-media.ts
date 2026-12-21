import { loadConfig, log, mediaKey, voiceKey } from "@inferazo/core";
import { logActivity, mediaItems, PgSpendMeter, voiceClips, withTenant } from "@inferazo/db";
import {
  type KieEndpoint,
  kieImage,
  kieVideo,
  ltxSeconds,
  MAX_SPEECH_CHARS,
  MediaProviderError,
  namesARealPerson,
  type OrEndpoint,
  type OrResult,
  orSpeech,
  SIZES,
  type TrialKind,
  type TrialModel,
  trialModel,
} from "@inferazo/media";
import { type Reservation, SpendCapReachedError } from "@inferazo/models";
import { and, count, eq, gte, ne } from "drizzle-orm";
import { kieTrialLabel, TRIAL_DATA_WARNING, trialPreviewLabel, type Work } from "../privacy";
import type { TenantContext } from "./context";
import { type Feature, getFeature, runsHere } from "./features";
import { HttpError } from "./http";
import type { MediaFeatureConfig } from "./media-services";
import { db, files } from "./services";
import { assertTrialActive, getSettings } from "./tenants";

/**
 * Inferazo Cloud's Voice and Images tabs: real pictures and short clips through kie.ai (open-weight Z-Image Turbo and
 * LTX 2.5) and speech through OpenRouter (open Kokoro 82M, zero-data-retention providers). Owner decisions,
 * 17 Dec 2026: "it's a trial, it's supposed to show every functionality" and "use open source as much as possible".
 * Only in saas, only when the operator has not pointed the area at its own service (MEDIA_IN_SAAS / VOICE_IN_SAAS),
 * only with the provider's key (KIE_API_KEY for pictures and clips, OPENROUTER_API_KEY for speech), and
 * TRIAL_MEDIA=0 switches it off.
 *
 * Every generation: per-tenant daily limits, a reservation against the tenant's spend cap before the call (so a clip
 * runs only when the remaining cap covers its price), settlement to OpenRouter's reported cost (or the reservation
 * when none is reported, so spend is never under-counted), one activity entry with the cost, and a label on the
 * result naming the model that made it.
 */

export const TRIAL_SPEEDS = [0.9, 1, 1.1];
/** A short selection of Kokoro's 54 voices, with plain names. */
export const TRIAL_VOICES: { id: string; name: string }[] = [
  { id: "af_heart", name: "Heart (US, female)" },
  { id: "af_bella", name: "Bella (US, female)" },
  { id: "am_michael", name: "Michael (US, male)" },
  { id: "am_adam", name: "Adam (US, male)" },
  { id: "bf_emma", name: "Emma (UK, female)" },
  { id: "bm_george", name: "George (UK, male)" },
];

export interface TrialLimits {
  imagesPerDay: number;
  videosPerDay: number;
  speechPerDay: number;
  videoSeconds: number;
  videoResolution: string;
}

function intEnv(env: Record<string, string | undefined>, k: string, d: number): number {
  const n = Number(env[k]);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : d;
}

/**
 * Per-tenant daily limits (UTC day). Env: TRIAL_IMAGES_PER_DAY, TRIAL_VIDEOS_PER_DAY, TRIAL_SPEECH_PER_DAY.
 * Clips: LTX 2.5 fast takes 6-20 s, so the trial makes the shortest, 6 s (~$0.32 at 720p); TRIAL_VIDEO_SECONDS can
 * raise it to 8 or 10.
 */
export function trialLimits(env: Record<string, string | undefined> = process.env): TrialLimits {
  return {
    imagesPerDay: intEnv(env, "TRIAL_IMAGES_PER_DAY", 10),
    videosPerDay: intEnv(env, "TRIAL_VIDEOS_PER_DAY", 1),
    speechPerDay: intEnv(env, "TRIAL_SPEECH_PER_DAY", 20),
    videoSeconds: ltxSeconds(Math.min(intEnv(env, "TRIAL_VIDEO_SECONDS", 6), 10)),
    videoResolution: "720p",
  };
}

/** True when this area's tab makes real media on Inferazo Cloud (Images: kie.ai key; Voice: OpenRouter key). */
export function trialMediaOn(area: Extract<Feature, "media" | "voice">, env = process.env): boolean {
  const cfg = loadConfig();
  const key = area === "media" ? !!env.KIE_API_KEY : !!cfg.openrouter.apiKey;
  return cfg.mode === "saas" && !runsHere(area, env) && key && env.TRIAL_MEDIA !== "0";
}

const WORK: Record<TrialKind, Work> = { image: "images", speech: "tts", video: "video" };

/** The label every trial result and tab carries (single source: lib/privacy.ts). */
export function trialLabel(kind: TrialKind, m: TrialModel = trialModel(kind)): string {
  if (m.provider === "kie") return kieTrialLabel(WORK[kind], m.name, m.licence);
  return trialPreviewLabel(WORK[kind], m.name, m.zdr, m.open);
}

/** Models the trial used before (stored items keep their label). */
const PAST: Record<string, Pick<TrialModel, "name" | "open" | "zdr" | "provider" | "licence">> = {
  "black-forest-labs/flux.2-klein-4b": {
    name: "FLUX.2 klein 4B",
    open: true,
    zdr: true,
    provider: "openrouter",
    licence: "Apache-2.0",
  },
  "google/gemini-omni-1.2-flash": {
    name: "Gemini Omni 1.2 Flash",
    open: false,
    zdr: false,
    provider: "openrouter",
    licence: "proprietary",
  },
};

/** Label for a stored item made by a Inferazo Cloud model, else null (an install's own models carry no label). */
export function labelForStored(kind: TrialKind, model: string): string | null {
  // Only Inferazo Cloud makes media through hosted services; an install's items (whatever their model id) never are.
  if (loadConfig().mode !== "saas") return null;
  const m = trialModel(kind);
  if (m.id === model) return trialLabel(kind, m);
  const past = PAST[model];
  if (past) return trialLabel(kind, { ...m, ...past, id: model });
  if (!model.includes("/")) return null;
  return trialLabel(kind, { ...m, id: model, name: model, open: false, zdr: false, provider: "openrouter" });
}

export function endpoint(): OrEndpoint {
  const c = loadConfig();
  const pollMs = Number(process.env.TRIAL_VIDEO_POLL_MS) || undefined;
  return { baseUrl: c.openrouter.baseUrl, apiKey: c.openrouter.apiKey ?? "", mode: c.mode, pollMs };
}

/** kie.ai: KIE_API_KEY (never logged), KIE_BASE_URL (tests point it at a fake). */
export function kieEndpoint(): KieEndpoint {
  const pollMs = Number(process.env.TRIAL_VIDEO_POLL_MS) || undefined;
  return {
    baseUrl: process.env.KIE_BASE_URL || "https://api.kie.ai",
    apiKey: process.env.KIE_API_KEY ?? "",
    mode: loadConfig().mode,
    pollMs,
  };
}

function startOfUtcDay(): Date {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

export interface UsedToday {
  images: number;
  videos: number;
  speech: number;
}

export async function usedToday(tenantId: string): Promise<UsedToday> {
  const since = startOfUtcDay();
  return withTenant(db(), tenantId, async (tx) => {
    const media = async (kind: string) =>
      (
        await tx
          .select({ n: count() })
          .from(mediaItems)
          .where(
            and(
              eq(mediaItems.tenantId, tenantId),
              eq(mediaItems.kind, kind),
              ne(mediaItems.status, "failed"),
              gte(mediaItems.createdAt, since),
            ),
          )
      )[0]?.n ?? 0;
    const speech =
      (
        await tx
          .select({ n: count() })
          .from(voiceClips)
          .where(
            and(eq(voiceClips.tenantId, tenantId), ne(voiceClips.status, "failed"), gte(voiceClips.createdAt, since)),
          )
      )[0]?.n ?? 0;
    return { images: await media("image"), videos: await media("video"), speech };
  });
}

/** What the tab needs to draw the trial state. */
export function trialInfo() {
  const l = trialLimits();
  const view = (k: TrialKind) => {
    const m = trialModel(k);
    return { id: m.id, name: m.name, open: m.open, licence: m.licence, zdr: m.zdr, label: trialLabel(k, m) };
  };
  return {
    warning: TRIAL_DATA_WARNING,
    limits: l,
    image: { ...view("image"), estimateUsd: trialModel("image").estimateUsd(1) },
    video: { ...view("video"), estimateUsd: trialModel("video").estimateUsd(l.videoSeconds) },
    speech: { ...view("speech"), voices: TRIAL_VOICES, speeds: TRIAL_SPEEDS },
  };
}

/** Pure: is there room today? Throws 429 with a plain sentence. */
export function assertUnderLimit(kind: TrialKind, used: UsedToday, l: TrialLimits, n = 1): void {
  const [have, max, what] =
    kind === "image"
      ? [used.images, l.imagesPerDay, "pictures"]
      : kind === "video"
        ? [used.videos, l.videosPerDay, "clips"]
        : [used.speech, l.speechPerDay, "speech clips"];
  if (have + n > max) {
    throw new HttpError(
      429,
      `The trial allows ${max} ${what} a day per workspace, and today's are used. Try again tomorrow (UTC).`,
      "daily_limit",
    );
  }
}

/** Reserve before the call; a reservation the cap can't cover is a plain 402. */
export async function reserve(tenantId: string, usd: number, what: string): Promise<Reservation> {
  try {
    return await new PgSpendMeter(db()).reserve(tenantId, usd);
  } catch (e) {
    if (e instanceof SpendCapReachedError) {
      const left = Math.max(0, e.capUsd - e.spentUsd);
      throw new HttpError(
        402,
        `${what} costs about $${usd.toFixed(2)} and this trial has $${left.toFixed(2)} of its $${e.capUsd.toFixed(2)} left.`,
        "spend_cap_reached",
      );
    }
    throw e;
  }
}

export async function settle(tenantId: string, r: Reservation, m: TrialModel, out: OrResult | null) {
  const meter = new PgSpendMeter(db());
  if (!out) return meter.release(r);
  const cost = out.costUsd ?? r.amountUsd;
  await meter.settle(r, {
    tenantId,
    providerKind: m.provider,
    model: m.id,
    generationId: out.generationId ?? undefined,
    promptTokens: 0,
    completionTokens: 0,
    costUsd: cost,
  });
  return cost;
}

async function logGeneration(
  ctx: TenantContext,
  e: { kind: TrialKind; id: string; model: TrialModel; costUsd: number; status: string; prompt: string; n?: number },
) {
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const s = await getSettings(tx, ctx.tenantId);
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: e.kind === "speech" ? "voice.generate" : "media.generate",
      targetType: e.kind === "speech" ? "voice" : "media",
      targetId: e.id,
      detail: {
        kind: e.kind,
        model: e.model.id,
        costUsd: Number(e.costUsd.toFixed(6)),
        status: e.status,
        via: e.model.provider === "kie" ? "kie.ai (Inferazo Cloud)" : "OpenRouter (Inferazo Cloud)",
        ...(e.n ? { n: e.n } : {}),
      },
      model: e.model.id,
      costUsd: e.costUsd,
      promptText: s.logPromptText ? e.prompt : null,
    });
  });
}

const MAX_PROMPT = 2000;

/** One picture or one clip per call (the trial keeps it small). */
export async function startTrialMedia(ctx: TenantContext, b: { kind: string; prompt: string; size: string }) {
  if (b.kind !== "image" && b.kind !== "video") {
    throw new HttpError(400, "The trial makes pictures and short clips; edits run on your own server");
  }
  const kind: TrialKind = b.kind;
  const prompt = String(b.prompt ?? "").trim();
  if (!prompt) throw new HttpError(400, kind === "video" ? "Describe the clip" : "Describe the picture");
  if (prompt.length > MAX_PROMPT) throw new HttpError(400, `Prompts up to ${MAX_PROMPT} characters`);
  if (!(b.size in SIZES)) throw new HttpError(400, "size must be 16:9, 1:1 or 9:16");
  const m = trialModel(kind);
  const l = trialLimits();
  const realPeople = await withTenant(db(), ctx.tenantId, async (tx) => {
    assertTrialActive(await getSettings(tx, ctx.tenantId));
    return (await getFeature<MediaFeatureConfig>(tx, ctx.tenantId, "media")).config.realPeople === true;
  });
  if (!realPeople && namesARealPerson(prompt)) {
    throw new HttpError(
      400,
      "Pictures of named real people are off for this workspace. An admin can switch them on in media settings.",
      "real_people_off",
    );
  }
  assertUnderLimit(kind, await usedToday(ctx.tenantId), l);
  const estimate = m.estimateUsd(kind === "video" ? l.videoSeconds : 1);
  const r = await reserve(ctx.tenantId, estimate, kind === "video" ? "A clip" : "A picture");

  const id = crypto.randomUUID();
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx.insert(mediaItems).values({
      id,
      tenantId: ctx.tenantId,
      kind,
      prompt,
      model: m.id,
      size: b.size,
      status: "running",
      createdBy: ctx.userId,
    }),
  );
  await recheck(ctx, kind, id, r, l);

  const run =
    kind === "video"
      ? kieVideo(kieEndpoint(), m, prompt, { seconds: l.videoSeconds, resolution: l.videoResolution, size: b.size })
      : kieImage(kieEndpoint(), m, prompt, b.size);
  void run
    .then(async (out) => {
      const key = mediaKey(ctx.tenantId, id);
      await files().put(ctx.tenantId, key, out.bytes);
      await finishMedia(ctx.tenantId, id, { status: "ready", storageKey: key, mime: out.mime });
      const cost = (await settle(ctx.tenantId, r, m, out)) ?? estimate;
      await logGeneration(ctx, { kind, id, model: m, costUsd: cost, status: "ready", prompt });
    })
    .catch(async (e) => {
      log.warn("trial media failed", { tenant_id: ctx.tenantId, error: (e as Error).message });
      const msg = e instanceof MediaProviderError ? e.message : "Generation failed";
      await finishMedia(ctx.tenantId, id, { status: "failed", error: msg.slice(0, 300) }).catch(() => {});
      await settle(ctx.tenantId, r, m, null).catch(() => {});
      await logGeneration(ctx, { kind, id, model: m, costUsd: 0, status: "failed", prompt }).catch(() => {});
    });
  return { ids: [id] };
}

/**
 * Two clicks at once can both pass the first check; counting again with our own row in place and backing out the
 * later one keeps the daily limit exact.
 */
async function recheck(ctx: TenantContext, kind: TrialKind, id: string, r: Reservation, l: TrialLimits) {
  try {
    assertUnderLimit(kind, await usedToday(ctx.tenantId), l, 0);
  } catch (e) {
    const table = kind === "speech" ? voiceClips : mediaItems;
    await withTenant(db(), ctx.tenantId, (tx) =>
      tx.delete(table).where(and(eq(table.tenantId, ctx.tenantId), eq(table.id, id))),
    );
    await new PgSpendMeter(db()).release(r);
    throw e;
  }
}

async function finishMedia(tenantId: string, id: string, set: Partial<typeof mediaItems.$inferInsert>) {
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(mediaItems)
      .set(set)
      .where(and(eq(mediaItems.tenantId, tenantId), eq(mediaItems.id, id))),
  );
}

export async function startTrialSpeech(
  ctx: TenantContext,
  b: { text?: unknown; voice?: unknown; speed?: unknown; title?: unknown },
) {
  const text = String(b.text ?? "").trim();
  if (!text) throw new HttpError(400, "Type the text to speak");
  if (text.length > MAX_SPEECH_CHARS) throw new HttpError(400, `Text up to ${MAX_SPEECH_CHARS} characters`);
  const speed = Number(b.speed ?? 1);
  if (!TRIAL_SPEEDS.includes(speed)) throw new HttpError(400, "speed must be 0.9, 1 or 1.1");
  const voice = String(b.voice ?? "");
  if (!TRIAL_VOICES.some((v) => v.id === voice)) throw new HttpError(400, "Pick a voice");
  const title =
    String(b.title ?? "")
      .trim()
      .slice(0, 80) || text.slice(0, 40);
  const m = trialModel("speech");
  await withTenant(db(), ctx.tenantId, async (tx) => assertTrialActive(await getSettings(tx, ctx.tenantId)));
  assertUnderLimit("speech", await usedToday(ctx.tenantId), trialLimits());
  const estimate = m.estimateUsd(text.length);
  const r = await reserve(ctx.tenantId, estimate, "This clip");

  const id = crypto.randomUUID();
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx.insert(voiceClips).values({
      id,
      tenantId: ctx.tenantId,
      title,
      text,
      voice,
      model: m.id,
      speed,
      format: "mp3",
      status: "running",
      createdBy: ctx.userId,
    }),
  );
  await recheck(ctx, "speech", id, r, trialLimits());
  void orSpeech(endpoint(), m, text, voice, speed)
    .then(async (out) => {
      const key = voiceKey(ctx.tenantId, id);
      await files().put(ctx.tenantId, key, out.bytes);
      await finishClip(ctx.tenantId, id, { status: "ready", storageKey: key, bytes: out.bytes.length });
      const cost = (await settle(ctx.tenantId, r, m, out)) ?? estimate;
      await logGeneration(ctx, { kind: "speech", id, model: m, costUsd: cost, status: "ready", prompt: text });
    })
    .catch(async (e) => {
      log.warn("trial speech failed", { tenant_id: ctx.tenantId, error: (e as Error).message });
      const msg = e instanceof MediaProviderError ? e.message : "Speech failed";
      await finishClip(ctx.tenantId, id, { status: "failed", error: msg.slice(0, 300) }).catch(() => {});
      await settle(ctx.tenantId, r, m, null).catch(() => {});
      await logGeneration(ctx, { kind: "speech", id, model: m, costUsd: 0, status: "failed", prompt: text }).catch(
        () => {},
      );
    });
  return { id };
}

async function finishClip(tenantId: string, id: string, set: Partial<typeof voiceClips.$inferInsert>) {
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(voiceClips)
      .set(set)
      .where(and(eq(voiceClips.tenantId, tenantId), eq(voiceClips.id, id))),
  );
}

/**
 * A bot's answer read aloud in voice chat (Inferazo Cloud): Kokoro through OpenRouter's zero-data-retention providers,
 * metered against the trial's spending cap like any speech, but returned to the person and never stored (the answer
 * belongs to their private conversation, while stored clips are the workspace's). The activity log gets the cost,
 * never the text.
 */
export async function trialSpeakNow(
  ctx: TenantContext,
  text: string,
  voice: string,
  speed = 1,
): Promise<{ bytes: Uint8Array; mime: string; costUsd: number; model: string; voice: string }> {
  const sp = TRIAL_SPEEDS.includes(speed) ? speed : 1;
  const v = TRIAL_VOICES.some((x) => x.id === voice) ? voice : TRIAL_VOICES[0]!.id;
  const m = trialModel("speech");
  await withTenant(db(), ctx.tenantId, async (tx) => assertTrialActive(await getSettings(tx, ctx.tenantId)));
  const estimate = m.estimateUsd(text.length);
  const r = await reserve(ctx.tenantId, estimate, "Reading this answer aloud");
  let out: OrResult;
  try {
    out = await orSpeech(endpoint(), m, text, v, sp);
  } catch (e) {
    await settle(ctx.tenantId, r, m, null).catch(() => {});
    log.warn("trial speak-now failed", { tenant_id: ctx.tenantId, error: (e as Error).message });
    throw new HttpError(502, "The voice didn't answer this time. Try again shortly.", "provider_error");
  }
  const cost = (await settle(ctx.tenantId, r, m, out)) ?? estimate;
  return { bytes: out.bytes, mime: out.mime, costUsd: cost, model: m.id, voice: v };
}
