import { loadConfig, log, mediaKey } from "@inferazo/core";
import { logActivity, mediaItems, withTenant } from "@inferazo/db";
import { catalogModel, kieImage, offeredFromServed, orSpeech, type SizeName, trialModel } from "@inferazo/media";
import { type ChatResult, meteredChat } from "@inferazo/models";
import { extractAudio, transcribe } from "@inferazo/scribe";
import { PgSpendMeterFactory } from "../ask-deps";
import { runsHere } from "../features";
import { imageProvider, serviceFor, speechProvider } from "../media-services";
import { resolveModel } from "../models";
import { db, files } from "../services";
import { sttUrl } from "../speech-to-text";
import { assertTrialActive, getSettings } from "../tenants";
import {
  assertUnderLimit,
  endpoint,
  kieEndpoint,
  reserve,
  settle,
  TRIAL_VOICES,
  trialLimits,
  trialMediaOn,
  usedToday,
} from "../trial-media";

/**
 * The paid or model-backed steps of a creation, each metered against the trial's cap where it costs money and each
 * in the Activity log: the model drafting the spec, narration (text to speech), pictures the draft asks for, and
 * our own speech-to-text for word timings. Every function takes the actor (a person, or a bot by id) explicitly.
 */
export interface Actor {
  tenantId: string;
  userId: string;
  email: string;
}

export interface ModelAnswer {
  text: string;
  model: string;
  costUsd: number;
}

/** One model call with the workspace's Ask model (trial: OpenRouter ZDR, reserved against the cap first). */
export async function draftCall(a: Actor, system: string, user: string, maxTokens = 3000): Promise<ModelAnswer> {
  const settings = await withTenant(db(), a.tenantId, (tx) => getSettings(tx, a.tenantId));
  assertTrialActive(settings);
  const resolved = await withTenant(db(), a.tenantId, (tx) => resolveModel(tx, a.tenantId, settings, "ask"));
  const req = {
    messages: [
      { role: "system" as const, content: system },
      { role: "user" as const, content: user },
    ],
    maxTokens,
    temperature: 0.4,
    noThinking: true,
  };
  const result: ChatResult = resolved.metered
    ? await meteredChat(
        { provider: resolved.provider, meter: PgSpendMeterFactory(), tenantId: a.tenantId, pricing: resolved.pricing },
        req,
      )
    : await resolved.provider.chat(req);
  const costUsd = result.usage.costUsd ?? 0;
  await withTenant(db(), a.tenantId, (tx) =>
    logActivity(tx, {
      tenantId: a.tenantId,
      actorId: a.userId,
      actorEmail: a.email,
      action: "model.call",
      targetType: "create",
      detail: { use: "create", provider: result.provider ?? null },
      model: result.model,
      promptTokens: result.usage.promptTokens,
      completionTokens: result.usage.completionTokens,
      costUsd,
    }),
  );
  return { text: result.text, model: result.model, costUsd };
}

// ---------------------------------------------------------------------------------------------------------------
// Narration

export interface SpeechSource {
  kind: "trial" | "service";
  voices: { id: string; name: string }[];
}

/** What can speak narration here, or null (narration is then not offered). */
export async function speechSource(a: Actor): Promise<SpeechSource | null> {
  if (!runsHere("voice") && trialMediaOn("voice")) return { kind: "trial", voices: TRIAL_VOICES };
  if (!runsHere("voice")) return null;
  const svc = await serviceFor(a as never, "speech").catch(() => null);
  if (!svc) return null;
  const voices = await speechProvider(svc)
    .voices()
    .catch(() => [] as string[]);
  return {
    kind: "service",
    voices: (voices.length ? voices : ["af_heart"]).slice(0, 40).map((v) => ({ id: v, name: v })),
  };
}

export async function speak(
  a: Actor,
  text: string,
  voice: string,
): Promise<{ bytes: Uint8Array; mime: string; costUsd: number }> {
  const src = await speechSource(a);
  if (!src) throw new Error("narration is not available on this server");
  const v = src.voices.some((x) => x.id === voice) ? voice : (src.voices[0]?.id ?? "af_heart");
  if (src.kind === "trial") {
    const m = trialModel("speech");
    const est = m.estimateUsd(text.length);
    const r = await reserve(a.tenantId, est, "The narration");
    try {
      const out = await orSpeech(endpoint(), m, text, v, 1);
      const cost = (await settle(a.tenantId, r, m, out)) ?? est;
      return { bytes: out.bytes, mime: out.mime, costUsd: cost };
    } catch (e) {
      await settle(a.tenantId, r, m, null).catch(() => {});
      throw e;
    }
  }
  const svc = await serviceFor(a as never, "speech");
  if (!svc) throw new Error("no speech service");
  const p = speechProvider(svc);
  const served = offeredFromServed("speech", await p.models());
  const pick = served.find((s) => /kokoro/i.test(s.id)) ?? served[0];
  if (!pick) throw new Error("the speech service has no offered model");
  const out = await p.speak({ model: pick.served, input: text, voice: v, speed: 1, format: "wav" });
  return { ...out, costUsd: 0 };
}

// ---------------------------------------------------------------------------------------------------------------
// Pictures the draft asks for ("gen:"): made like the Images tab makes them and kept in the Library.

export function picturesAvailable(): boolean {
  return (!runsHere("media") && trialMediaOn("media")) || runsHere("media");
}

export async function makePicture(
  a: Actor,
  prompt: string,
  size: SizeName,
): Promise<{ mediaId: string; bytes: Uint8Array; mime: string; costUsd: number; label: string | null }> {
  const id = crypto.randomUUID();
  let bytes: Uint8Array;
  let mime: string;
  let model: string;
  let costUsd = 0;
  if (!runsHere("media") && trialMediaOn("media")) {
    assertUnderLimit("image", await usedToday(a.tenantId), trialLimits());
    const m = trialModel("image");
    const est = m.estimateUsd(1);
    const r = await reserve(a.tenantId, est, "A picture");
    try {
      const out = await kieImage(kieEndpoint(), m, prompt, size);
      costUsd = (await settle(a.tenantId, r, m, out)) ?? est;
      bytes = out.bytes;
      mime = out.mime;
      model = m.id;
    } catch (e) {
      await settle(a.tenantId, r, m, null).catch(() => {});
      throw e;
    }
  } else {
    const svc = await serviceFor(a as never, "images");
    if (!svc) throw new Error("no picture service");
    const p = imageProvider(svc);
    const served = offeredFromServed("image", await p.models());
    const pick = served.find((s) => /z-image/i.test(s.id)) ?? served[0];
    if (!pick) throw new Error("the picture service has no offered model");
    const [out] = await p.generate({ kind: "image", model: pick.served, prompt, size, n: 1 });
    if (!out) throw new Error("no picture came back");
    bytes = out.bytes;
    mime = out.mime;
    model = pick.id;
  }
  const key = mediaKey(a.tenantId, id);
  await files().put(a.tenantId, key, bytes);
  await withTenant(db(), a.tenantId, async (tx) => {
    await tx.insert(mediaItems).values({
      id,
      tenantId: a.tenantId,
      kind: "image",
      prompt,
      model,
      size,
      status: "ready",
      storageKey: key,
      mime,
      createdBy: a.userId,
    });
    await logActivity(tx, {
      tenantId: a.tenantId,
      actorId: a.userId,
      actorEmail: a.email,
      action: "media.generate",
      targetType: "media",
      targetId: id,
      detail: { kind: "image", size, for: "create", costUsd },
      model,
      costUsd,
    });
  });
  const cat = catalogModel(model);
  return { mediaId: id, bytes, mime, costUsd, label: loadConfig().mode === "saas" ? (cat?.name ?? model) : null };
}

// ---------------------------------------------------------------------------------------------------------------
// Word timings from our own speech-to-text service (services/stt): audio never goes to an outside AI company.

export interface Timed {
  words: { start: number; end: number; word: string }[];
  segments: { start: number; end: number; text: string }[];
  seconds: number | null;
  model: string;
}

export async function wordTimings(
  a: Actor,
  audio: Uint8Array | Blob,
  filename: string,
  mime: string,
  o: { extract?: boolean } = {},
): Promise<Timed> {
  const cfg = {
    url: sttUrl(),
    apiKey: process.env.STT_API_KEY || undefined,
    model: process.env.STT_MODEL,
    timeoutMs: 30 * 60_000,
  };
  let body: Uint8Array | Blob = audio;
  let name = filename;
  let type = mime;
  if (o.extract) {
    const ex = await extractAudio(cfg, audio, filename, mime);
    if (ex) {
      body = ex.audio;
      name = "audio.flac";
      type = "audio/flac";
    }
  }
  const t = await transcribe(cfg, body, name, type, fetch, undefined, { words: true, language: null });
  await withTenant(db(), a.tenantId, (tx) =>
    logActivity(tx, {
      tenantId: a.tenantId,
      actorId: a.userId,
      actorEmail: a.email,
      action: "create.transcribe",
      targetType: "create",
      detail: { seconds: t.durationS === null ? null : Math.round(t.durationS), words: t.words.length },
      model: t.model,
    }),
  ).catch((e) => log.warn("activity log failed", { tenant_id: a.tenantId, error: (e as Error).message }));
  return { words: t.words, segments: t.segments, seconds: t.durationS, model: t.model };
}
