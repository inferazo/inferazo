import { loadConfig, log, voiceKey } from "@inferazo/core";
import { logActivity, voiceClips, withTenant } from "@inferazo/db";
import {
  CATALOG,
  catalogModel,
  MAX_SPEECH_CHARS,
  MediaProviderError,
  NOT_OFFERED,
  offeredFromServed,
} from "@inferazo/media";
import { and, count, desc, eq, inArray, lt } from "drizzle-orm";
import { modelLabel } from "../privacy";
import { VOICE_SAMPLE, voiceCard } from "../voices";
import type { TenantContext } from "./context";
import { assertRunsHere, getFeature, getFeatureSecrets, runsHere } from "./features";
import { HttpError } from "./http";
import { publicService, serviceFor, speechProvider, type VoiceFeatureConfig } from "./media-services";
import { db, files } from "./services";
import { assertTrialActive, getSettings } from "./tenants";
import {
  labelForStored,
  startTrialSpeech,
  TRIAL_VOICES,
  trialInfo,
  trialMediaOn,
  trialSpeakNow,
  usedToday,
} from "./trial-media";

/**
 * Voice (S.voice): text to speech on the office's own server, stored under tenants/<tenant_id>/voice/<id>/file.
 * Cloning a person's voice needs the service to support it, an admin, and that person's recorded consent,
 * which goes in the activity log.
 */
export const SPEEDS = [0.9, 1, 1.1];
export const MAX_RUNNING = 4;
export const MAX_SAMPLE_BYTES = 10 * 1024 * 1024;

export function publicClip(r: typeof voiceClips.$inferSelect) {
  return {
    id: r.id,
    title: r.title,
    text: r.text,
    voice: r.voice,
    model: r.model,
    modelName: catalogModel(r.model)?.name ?? modelLabel(r.model),
    label: labelForStored("speech", r.model),
    speed: r.speed,
    format: r.format,
    status: r.status,
    bytes: r.bytes,
    error: r.error,
    createdBy: r.createdBy,
    createdAt: r.createdAt,
    url: r.status === "ready" ? `/api/voice/${r.id}/file` : null,
  };
}

export function voiceCatalog() {
  return {
    offered: CATALOG.filter((m) => m.kind === "speech"),
    notOffered: NOT_OFFERED.filter((m) => m.kind === "speech"),
  };
}

async function service(ctx: TenantContext) {
  const s = await serviceFor(ctx, "speech");
  if (!s) return { configured: false as const, models: [], voices: [] as string[], cloning: false, error: null };
  try {
    const p = speechProvider(s);
    const [served, voices] = await Promise.all([p.models(), p.voices()]);
    return {
      configured: true as const,
      models: offeredFromServed("speech", served).map((o) => ({
        id: o.id,
        served: o.served,
        label: o.model.label,
        name: o.model.name,
      })),
      voices: voices.slice(0, 100),
      cloning: s.cfg.cloning === true,
      error: null,
    };
  } catch (e) {
    return {
      configured: true as const,
      models: [],
      voices: [],
      cloning: false,
      error: (e as Error).message.slice(0, 200),
    };
  }
}

/** Work cut off by a restart stays "running"; after 0.5 h it is marked failed so it stops counting as busy. */
async function expireStale(tenantId: string) {
  const before = new Date(Date.now() - 0.5 * 3_600_000);
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(voiceClips)
      .set({ status: "failed", error: "Interrupted (the server restarted)" })
      .where(
        and(eq(voiceClips.tenantId, tenantId), eq(voiceClips.status, "running"), lt(voiceClips.createdAt, before)),
      ),
  );
}

export async function voiceOverview(ctx: TenantContext) {
  await expireStale(ctx.tenantId);
  const here = runsHere("voice");
  const base = { runsHere: here, mode: loadConfig().mode, catalog: voiceCatalog(), speeds: SPEEDS };
  if (!here) {
    if (!trialMediaOn("voice")) return { ...base, service: null, clips: [], trial: null };
    const clips = await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .select()
        .from(voiceClips)
        .where(eq(voiceClips.tenantId, ctx.tenantId))
        .orderBy(desc(voiceClips.createdAt))
        .limit(50),
    );
    return {
      ...base,
      service: null,
      clips: clips.map(publicClip),
      trial: { ...trialInfo(), used: await usedToday(ctx.tenantId) },
    };
  }
  const [svc, clips] = await Promise.all([
    service(ctx),
    withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .select()
        .from(voiceClips)
        .where(eq(voiceClips.tenantId, ctx.tenantId))
        .orderBy(desc(voiceClips.createdAt))
        .limit(50),
    ),
  ]);
  return { ...base, service: svc, clips: clips.map(publicClip), trial: null };
}

export interface SpeakInput {
  text?: unknown;
  voice?: unknown;
  model?: unknown;
  speed?: unknown;
  format?: unknown;
  title?: unknown;
}

export async function startClip(ctx: TenantContext, b: SpeakInput) {
  await expireStale(ctx.tenantId);
  if (!runsHere("voice") && trialMediaOn("voice")) return startTrialSpeech(ctx, b);
  assertRunsHere("voice");
  const text = String(b.text ?? "").trim();
  if (!text) throw new HttpError(400, "Type the text to speak");
  if (text.length > MAX_SPEECH_CHARS) throw new HttpError(400, `Text up to ${MAX_SPEECH_CHARS} characters`);
  const speed = Number(b.speed ?? 1);
  if (!SPEEDS.includes(speed)) throw new HttpError(400, "speed must be 0.9, 1 or 1.1");
  const format = b.format === "wav" ? "wav" : b.format === "mp3" || b.format === undefined ? "mp3" : null;
  if (!format) throw new HttpError(400, "format must be mp3 or wav");
  const voice = String(b.voice ?? "");
  if (!/^[\w.:-]{1,80}$/.test(voice)) throw new HttpError(400, "Pick a voice");
  const svc = await serviceFor(ctx, "speech");
  if (!svc) throw new HttpError(409, "No speech service is set up yet", "not_configured");
  const cat = catalogModel(String(b.model ?? ""));
  if (cat?.kind !== "speech") throw new HttpError(400, "That voice model is not offered");
  const p = speechProvider(svc);
  const served = offeredFromServed(
    "speech",
    await p.models().catch((e) => {
      throw new HttpError(502, `The speech service did not answer: ${(e as Error).message}`, "provider_error");
    }),
  ).find((o) => o.id === cat.id);
  if (!served) throw new HttpError(400, `${cat.name} is not installed on the speech service`);
  const title =
    String(b.title ?? "")
      .trim()
      .slice(0, 80) || text.slice(0, 40);

  const id = crypto.randomUUID();
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const settings = await getSettings(tx, ctx.tenantId);
    assertTrialActive(settings);
    const [r] = await tx
      .select({ n: count() })
      .from(voiceClips)
      .where(and(eq(voiceClips.tenantId, ctx.tenantId), eq(voiceClips.status, "running")));
    if ((r?.n ?? 0) >= MAX_RUNNING) throw new HttpError(429, "Wait for the clips already being made", "busy");
    await tx.insert(voiceClips).values({
      id,
      tenantId: ctx.tenantId,
      title,
      text,
      voice,
      model: cat.id,
      speed,
      format,
      status: "running",
      createdBy: ctx.userId,
    });
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "voice.generate",
      targetType: "voice",
      targetId: id,
      detail: { model: cat.id, voice, speed, format, chars: text.length },
      model: cat.id,
      promptText: settings.logPromptText ? text : null,
    });
  });

  void p
    .speak({ model: served.served, input: text, voice, speed, format })
    .then(async (out) => {
      const key = voiceKey(ctx.tenantId, id);
      await files().put(ctx.tenantId, key, out.bytes);
      await finish(ctx.tenantId, id, { status: "ready", storageKey: key, bytes: out.bytes.length });
    })
    .catch(async (e) => {
      log.warn("speech failed", { tenant_id: ctx.tenantId, error: (e as Error).message });
      const msg = e instanceof MediaProviderError ? e.message : "Speech failed";
      await finish(ctx.tenantId, id, { status: "failed", error: msg.slice(0, 300) }).catch(() => {});
    });
  return { id };
}

async function finish(tenantId: string, id: string, set: Partial<typeof voiceClips.$inferInsert>) {
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(voiceClips)
      .set(set)
      .where(and(eq(voiceClips.tenantId, tenantId), eq(voiceClips.id, id))),
  );
}

export async function getClip(ctx: TenantContext, id: string) {
  const [r] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(voiceClips)
      .where(and(eq(voiceClips.tenantId, ctx.tenantId), eq(voiceClips.id, id))),
  );
  if (!r) throw new HttpError(404, "Not found");
  return r;
}

export async function clipsById(ctx: TenantContext, ids: string[]) {
  if (!ids.length) return [];
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(voiceClips)
      .where(and(eq(voiceClips.tenantId, ctx.tenantId), inArray(voiceClips.id, ids.slice(0, 50)))),
  );
  return rows.map(publicClip);
}

export async function deleteClip(ctx: TenantContext, id: string) {
  const r = await getClip(ctx, id);
  // The workspace's items: admins may delete any, a member only what they made.
  if (r.createdBy !== ctx.userId && ctx.role !== "owner" && ctx.role !== "admin")
    throw new HttpError(403, "You can delete only what you made; an admin can delete anything", "forbidden");
  if (r.storageKey) await files().delete(ctx.tenantId, r.storageKey);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx.delete(voiceClips).where(and(eq(voiceClips.tenantId, ctx.tenantId), eq(voiceClips.id, id)));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "voice.delete",
      targetType: "voice",
      targetId: id,
    });
  });
}

/** Clone a voice from a sample: admins only, the service must support it, and consent is recorded. */
export async function cloneVoice(ctx: TenantContext, fd: FormData) {
  assertRunsHere("voice");
  const svc = await serviceFor(ctx, "speech");
  if (!svc) throw new HttpError(409, "No speech service is set up yet", "not_configured");
  if (svc.cfg.cloning !== true) {
    throw new HttpError(
      409,
      "This speech service does not clone voices (Qwen3-TTS, Chatterbox or CosyVoice can)",
      "no_cloning",
    );
  }
  const name = String(fd.get("name") ?? "").trim();
  const speaker = String(fd.get("speaker") ?? "").trim();
  if (!/^[\w .'-]{1,40}$/.test(name)) throw new HttpError(400, "Name the voice (letters and spaces, up to 40)");
  if (!speaker) throw new HttpError(400, "Whose voice is it?");
  if (fd.get("consent") !== "yes") {
    throw new HttpError(400, "Cloning needs the speaker's recorded consent: tick that they agreed", "consent_required");
  }
  const file = fd.get("sample");
  if (!(file instanceof File) || file.size === 0) throw new HttpError(400, "Add a short recording of the voice");
  if (file.size > MAX_SAMPLE_BYTES) throw new HttpError(413, "Samples up to 10 MB");
  const voice = await speechProvider(svc)
    .clone(name, { bytes: new Uint8Array(await file.arrayBuffer()), mime: file.type || "audio/wav" })
    .catch((e) => {
      throw new HttpError(502, (e as Error).message.slice(0, 200), "provider_error");
    });
  await withTenant(db(), ctx.tenantId, (tx) =>
    logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "voice.clone",
      targetType: "voice",
      targetId: voice,
      detail: { name, speaker: speaker.slice(0, 80), consent: "confirmed by admin", sampleBytes: file.size },
    }),
  );
  return { voice };
}

export async function voiceSettings(ctx: TenantContext) {
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const f = await getFeature<VoiceFeatureConfig>(tx, ctx.tenantId, "voice");
    const secrets = f.hasSecrets ? ((await getFeatureSecrets(tx, ctx.tenantId, "voice")) ?? {}) : {};
    const saas = loadConfig().mode === "saas";
    return {
      mode: loadConfig().mode,
      runsHere: runsHere("voice"),
      editable: !saas,
      speech: saas ? null : publicService(f.config.speech, !!secrets.speech),
    };
  });
}

/**
 * Voices a conversation with a bot can be read aloud in (voice chat): on Inferazo Cloud the Kokoro voices through
 * OpenRouter (metered against the trial's cap), on a server its own speech service's voices. `model` is the speech
 * model startClip needs on a server (null in the trial).
 */
export async function chatVoices(ctx: TenantContext): Promise<{
  available: boolean;
  metered: boolean;
  voices: { id: string; name: string; line: string }[];
  model: string | null;
  why: string | null;
}> {
  if (!runsHere("voice")) {
    if (!trialMediaOn("voice"))
      return { available: false, metered: false, voices: [], model: null, why: "Speech is not switched on here" };
    return {
      available: true,
      metered: true,
      voices: TRIAL_VOICES.map((v) => voiceCard(v.id, v.name)),
      model: null,
      why: null,
    };
  }
  const s = await service(ctx);
  if (!s.configured)
    return { available: false, metered: false, voices: [], model: null, why: "No speech service is set up yet" };
  if (s.error || !s.models.length || !s.voices.length)
    return { available: false, metered: false, voices: [], model: null, why: "The speech service has no voices ready" };
  return {
    available: true,
    metered: false,
    voices: s.voices.map((v) => voiceCard(v)),
    model: s.models[0]!.id,
    why: null,
  };
}

/**
 * Speech for a bot's answer in voice chat, returned and not stored (see trialSpeakNow): Inferazo Cloud's Kokoro, or
 * this server's own speech service with the conversation's voice (the first one when that voice is gone).
 */
export async function speakNow(
  ctx: TenantContext,
  text: string,
  voice: string | null,
  speed = 1,
): Promise<{ bytes: Uint8Array; mime: string; costUsd: number; model: string; voice: string }> {
  const t = text.trim().slice(0, MAX_SPEECH_CHARS);
  const sp = SPEEDS.includes(speed) ? speed : 1;
  if (!t) throw new HttpError(400, "Nothing to read aloud");
  if (!runsHere("voice")) {
    if (!trialMediaOn("voice")) throw new HttpError(409, "Speech is not switched on here", "not_configured");
    return trialSpeakNow(ctx, t, voice ?? "", sp);
  }
  await withTenant(db(), ctx.tenantId, async (tx) => assertTrialActive(await getSettings(tx, ctx.tenantId)));
  const v = await chatVoices(ctx);
  if (!v.available || !v.model) throw new HttpError(409, v.why ?? "No speech service is set up yet", "not_configured");
  const svc = await serviceFor(ctx, "speech");
  if (!svc) throw new HttpError(409, "No speech service is set up yet", "not_configured");
  const p = speechProvider(svc);
  const served = offeredFromServed("speech", await p.models()).find((o) => o.id === v.model);
  if (!served) throw new HttpError(409, "The speech model is not installed", "not_configured");
  const chosen = v.voices.some((x) => x.id === voice) ? voice! : v.voices[0]!.id;
  try {
    const out = await p.speak({ model: served.served, input: t, voice: chosen, speed: sp, format: "mp3" });
    return { bytes: out.bytes, mime: out.mime, costUsd: 0, model: v.model, voice: chosen };
  } catch (e) {
    log.warn("speak-now failed", { tenant_id: ctx.tenantId, error: (e as Error).message });
    throw new HttpError(502, "The speech service didn't answer. Try again shortly.", "provider_error");
  }
}

/**
 * A voice's ▶ sample in the voice picker: VOICE_SAMPLE read in that voice. Kept in memory per voice (and per
 * workspace on its own speech service), so the trial's speech allowance is used once for each voice, not on every
 * press; the browser keeps it too.
 */
const samples = new Map<string, { bytes: Uint8Array; mime: string }>();
export async function voiceSample(ctx: TenantContext, voice: unknown) {
  const id = String(voice ?? "");
  const v = await chatVoices(ctx);
  if (!v.available) throw new HttpError(409, v.why ?? "No speech service is set up yet", "not_configured");
  if (!v.voices.some((x) => x.id === id)) throw new HttpError(400, "Pick one of the voices");
  const key = `${runsHere("voice") ? ctx.tenantId : "trial"}:${v.model ?? ""}:${id}`;
  const hit = samples.get(key);
  if (hit) return { ...hit, cached: true };
  const out = await speakNow(ctx, VOICE_SAMPLE, id, 1);
  if (samples.size > 200) samples.delete(samples.keys().next().value!);
  samples.set(key, { bytes: out.bytes, mime: out.mime });
  return { bytes: out.bytes, mime: out.mime, cached: false };
}
