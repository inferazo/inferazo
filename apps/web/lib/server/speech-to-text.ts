import { logActivity, withTenant } from "@inferazo/db";
import { SttError, transcribe } from "@inferazo/scribe";
import { sttLanguage } from "../bot-call";
import type { TenantContext } from "./context";
import { HttpError } from "./http";
import { db } from "./services";
import { assertTrialActive, getSettings } from "./tenants";

/**
 * Speech to text in the Voice tab: the file goes to our own STT service (services/stt, faster-whisper on CPU), in the
 * Inferazo Cloud too; it is transcribed and dropped, never stored. STT_URL points at it (compose: http://stt:8092).
 * The service shares a CPU with live sites, so this process sends at most STT_MAX_CONCURRENT (default 1) at a time.
 */
export const MAX_STT_BYTES = 25 * 1024 * 1024;
let running = 0;

export function sttUrl(env = process.env): string {
  return env.STT_URL || "http://localhost:8092";
}

/**
 * `as` names the activity event for other places that turn speech into text (dictating to a bot, a voice-chat turn);
 * the default is the Voice tab's "voice.transcribe".
 */
export async function transcribeUpload(
  ctx: TenantContext,
  file: unknown,
  as: {
    action: string;
    targetType: string;
    targetId?: string;
    detail?: Record<string, unknown>;
    language?: string;
  } = {
    action: "voice.transcribe",
    targetType: "voice",
  },
) {
  if (!(file instanceof File) || file.size === 0) throw new HttpError(400, "Add a recording or an audio file");
  if (file.size > MAX_STT_BYTES) throw new HttpError(413, "Audio up to 25 MB (about 25 minutes of speech)");
  if (file.type && !/^(audio|video)\//.test(file.type)) throw new HttpError(415, "That isn't an audio file");
  await withTenant(db(), ctx.tenantId, async (tx) => assertTrialActive(await getSettings(tx, ctx.tenantId)));
  const max = Math.max(1, Number(process.env.STT_MAX_CONCURRENT ?? 1) || 1);
  if (running >= max) throw new HttpError(429, "Another recording is being transcribed; try again in a moment", "busy");
  running++;
  const t0 = Date.now();
  try {
    // A call's language: one the model takes (an English-only Whisper gets "en"); "auto" sends an empty language,
    // so the service detects it (before 18 Dec 2026 "auto" sent nothing and the service fell back to English).
    const lang = as.language === undefined ? undefined : sttLanguage(await sttModel(), as.language);
    const t = await transcribe(
      {
        url: sttUrl(),
        apiKey: process.env.STT_API_KEY || undefined,
        model: process.env.STT_MODEL,
        timeoutMs: 10 * 60_000,
      },
      new Uint8Array(await file.arrayBuffer()),
      file.name || "audio",
      file.type,
      fetch,
      undefined,
      lang === undefined ? {} : { language: lang === "auto" ? null : lang },
    );
    await withTenant(db(), ctx.tenantId, (tx) =>
      logActivity(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorEmail: ctx.email,
        action: as.action,
        targetType: as.targetType,
        targetId: as.targetId,
        detail: {
          ...as.detail,
          seconds: t.durationS === null ? null : Math.round(t.durationS),
          characters: t.text.length,
          sttMs: Date.now() - t0,
        },
        model: t.model,
      }),
    );
    return { text: t.text, durationS: t.durationS, model: t.model };
  } catch (e) {
    if (e instanceof SttError)
      throw new HttpError(502, "Speech-to-text didn't answer. Try again shortly.", "stt_error");
    throw e;
  } finally {
    running--;
  }
}

/**
 * The speech-to-text model in use: STT_MODEL when set, else what our stt service's /health says (kept 5 minutes).
 * Null when it can't be told (another server behind STT_URL): then every language is offered.
 */
let modelSeen: { at: number; model: string | null } | null = null;
export async function sttModel(): Promise<string | null> {
  if (process.env.STT_MODEL) return process.env.STT_MODEL;
  if (modelSeen && Date.now() - modelSeen.at < 5 * 60_000) return modelSeen.model;
  let model: string | null = null;
  try {
    const r = await fetch(`${sttUrl().replace(/\/+$/, "")}/health`, { signal: AbortSignal.timeout(2000) });
    if (r.ok) model = ((await r.json()) as { model?: string }).model ?? null;
  } catch {
    model = null;
  }
  modelSeen = { at: Date.now(), model };
  return model;
}
