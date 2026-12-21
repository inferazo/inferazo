/**
 * One scribe job: audio -> transcript with timed sentences (STT) -> a draft in the note's template (model) -> review. Runs on the
 * worker. The audio is read from the tenant's storage prefix and sent only to the STT URL configured
 * for this install; the transcript goes only to the tenant's model source.
 */
import { type LocalStorage, scribeLiveChunkKey, tenantLogger, uploadPartKey } from "@inferazo/core";
import {
  type Db,
  logActivity,
  scribeLiveSessions,
  scribeNotes,
  scribeTemplates,
  uploads,
  withTenant,
} from "@inferazo/db";
import type { ChatProvider, ChatRequest, ChatResult, Pricing, SpendMeter } from "@inferazo/models";
import { ModelNoAnswerError, meteredChat } from "@inferazo/models";
import { and, eq } from "drizzle-orm";
import { checkNote, NOTE_MAX_TOKENS, parseSoap, SOAP_SYSTEM, soapUser } from "./soap";
import { extractAudio, type SttConfig, TOO_LONG, transcribe } from "./stt";
import {
  medicinesList,
  type NoteSection,
  type NoteTemplate,
  parseSections,
  templateById,
  templateSystem,
} from "./templates";

/** Our own extracted sound track: transcribed as it is, never extracted twice. */
export const EXTRACTED_SUFFIX = ".16k.flac";
export const MAX_SECONDS = 60 * 60;
/** Long recordings are transcribed in windows this long, so progress can be shown (Transcribing 40%). */
export const WINDOW_SECONDS = 600;

/** The windows a recording is transcribed in: one call (null) up to 15 minutes, else 10-minute windows. */
export function transcriptionWindows(durationS: number | null): ({ start: number; end: number } | null)[] {
  if (!durationS || durationS <= WINDOW_SECONDS * 1.5) return [null];
  const out: { start: number; end: number }[] = [];
  for (let s = 0; s < durationS; s += WINDOW_SECONDS)
    out.push({ start: s, end: Math.min(durationS, s + WINDOW_SECONDS) });
  return out;
}

/** A draft cut off at NOTE_MAX_TOKENS (or all of it spent thinking) is asked for once more with this much room. */
export const NOTE_RETRY_MAX_TOKENS = 8192;
export const NOTE_NO_ROOM =
  "The model ran out of room writing this note, even with twice the space. Press Retry; if it happens again, ask your admin to check the model's output limit.";
export const NOTE_CUT_FLAG = "The draft was cut off at the model's length limit: check its end against the recording.";

/**
 * The draft call with room to finish. Thinking is off (noThinking), but a server or provider that thinks anyway, or a
 * long template note, can still stop at the limit: then it is asked once more with NOTE_RETRY_MAX_TOKENS. A draft
 * still cut off is kept (cut: true, flagged for review); one with no text at all fails with NOTE_NO_ROOM, and the
 * person can press Retry.
 */
export async function draftWithRoom(
  call: (maxTokens: number) => Promise<ChatResult>,
): Promise<{ r: ChatResult; cut: boolean; retried: boolean }> {
  const ranOut = (e: unknown) => e instanceof ModelNoAnswerError && e.result.finishReason === "length";
  try {
    const r = await call(NOTE_MAX_TOKENS);
    if (r.finishReason !== "length") return { r, cut: false, retried: false };
  } catch (e) {
    if (!ranOut(e)) throw e;
  }
  try {
    const r = await call(NOTE_RETRY_MAX_TOKENS);
    return { r, cut: r.finishReason === "length", retried: true };
  } catch (e) {
    if (ranOut(e)) throw new Error(NOTE_NO_ROOM);
    throw e;
  }
}

export interface ScribeModel {
  provider: ChatProvider;
  model: string;
  metered: boolean;
  pricing?: Pricing;
}

export interface ScribeDeps {
  db: Db;
  files: LocalStorage;
  stt: SttConfig;
  meter: SpendMeter;
  /** Resolve the tenant's model (same rules as Ask). */
  model: (tenantId: string) => Promise<ScribeModel>;
  fetch?: typeof fetch;
}

export async function processScribeNote(d: ScribeDeps, tenantId: string, noteId: string): Promise<void> {
  const log = tenantLogger(tenantId);
  const [note] = await withTenant(d.db, tenantId, (tx) =>
    tx
      .select()
      .from(scribeNotes)
      .where(and(eq(scribeNotes.tenantId, tenantId), eq(scribeNotes.id, noteId))),
  );
  if (!note || !["transcribing", "drafting"].includes(note.status)) return;
  const set = (v: Partial<typeof scribeNotes.$inferInsert>) =>
    withTenant(d.db, tenantId, (tx) =>
      tx
        .update(scribeNotes)
        .set({ ...v, updatedAt: new Date() })
        .where(and(eq(scribeNotes.tenantId, tenantId), eq(scribeNotes.id, noteId))),
    );
  try {
    let transcript = note.transcript;
    if (!transcript) {
      if (!note.audioKey) throw new Error("The recording was deleted before it was transcribed");
      const t0 = Date.now();
      // 1. Sound only: any audio or video file becomes 16 kHz mono FLAC (much smaller than a phone video), stored in
      //    place of the upload, with its length; over 60 minutes it stops here with the limit in plain words.
      let filename = note.filename;
      let mime = note.mime;
      let durationS = note.durationS ?? null;
      if (!filename.endsWith(EXTRACTED_SUFFIX)) {
        const original = await d.files.blob(tenantId, note.audioKey, mime);
        const ex = await extractAudio(d.stt, original, filename, mime, d.fetch);
        if (ex) {
          if (ex.durationS > MAX_SECONDS + 1) throw new Error(TOO_LONG);
          await d.files.put(tenantId, note.audioKey, ex.audio);
          filename = `${filename.replace(/\.[^.]+$/, "")}${EXTRACTED_SUFFIX}`;
          mime = "audio/flac";
          durationS = ex.durationS;
          await set({ filename, mime, durationS, sizeBytes: ex.audio.length, progress: 0 });
        }
      }
      // 2. Transcribe; long recordings 10 minutes at a time so the list can show how far it is.
      const audio = await d.files.blob(tenantId, note.audioKey, mime);
      const windows = transcriptionWindows(durationS);
      const parts: string[] = [];
      const segments: { start: number; end: number; text: string }[] = [];
      let model = "stt";
      let heard: number | null = durationS;
      for (let i = 0; i < windows.length; i++) {
        const tr = await transcribe(d.stt, audio, filename, mime, d.fetch, windows[i] ?? undefined);
        if (tr.text) parts.push(tr.text);
        segments.push(...tr.segments);
        model = tr.model;
        heard ??= tr.durationS;
        if (windows.length > 1) await set({ progress: Math.round(((i + 1) / windows.length) * 100) });
      }
      transcript = parts.join(" ").trim();
      if (!transcript) throw new Error("No speech was heard in the recording");
      await set({
        transcript,
        segments: segments.length ? segments : null,
        sttModel: model,
        durationS: heard,
        status: "drafting",
        progress: 100,
      });
      const tr = { model, durationS: heard };
      await withTenant(d.db, tenantId, (tx) =>
        logActivity(tx, {
          tenantId,
          action: "scribe.transcribed",
          targetType: "scribe_note",
          targetId: noteId,
          detail: { model: tr.model, seconds: (Date.now() - t0) / 1000, audioSeconds: tr.durationS },
        }),
      );
    }
    const tpl = await noteTemplate(d.db, tenantId, note.template);
    const m = await d.model(tenantId);
    const clinical = tpl.kind === "clinical";
    const req: ChatRequest = {
      messages: [
        { role: "system" as const, content: clinical ? SOAP_SYSTEM : templateSystem(tpl) },
        { role: "user" as const, content: soapUser(transcript) },
      ],
      maxTokens: NOTE_MAX_TOKENS,
      temperature: 0,
      // No thinking, on every server. chat_template_kwargs alone only reaches local Qwen servers; OpenRouter ignored
      // it and Qwen4 35B-A3B spent all 2048 tokens thinking on a 13-minute recording in the trial (17 Dec 2026:
      // "The model returned no answer (it ran out of tokens while thinking)"). noThinking maps to
      // reasoning:{enabled:false} on OpenRouter and, on-prem, to the switch of the local server found there
      // (Ollama ignores enable_thinking and needs reasoning_effort "none": packages/models/src/thinking.ts).
      noThinking: true,
    };
    const { r, cut, retried } = await draftWithRoom((maxTokens) =>
      m.metered
        ? meteredChat({ provider: m.provider, meter: d.meter, tenantId, pricing: m.pricing }, { ...req, maxTokens })
        : m.provider.chat({ ...req, maxTokens }),
    );
    if (retried) log.warn("scribe draft hit the token limit; asked again with more room", { note: noteId, cut });
    if (clinical) {
      const soap = parseSoap(r.text);
      await set({
        note: soap,
        sections: soapSections(soap),
        noteModel: r.model,
        flags: [...(cut ? [NOTE_CUT_FLAG] : []), ...checkNote(soap, transcript)],
        status: "review",
        error: null,
      });
    } else {
      await set({
        sections: parseSections(r.text, tpl.headings),
        noteModel: r.model,
        flags: cut ? [NOTE_CUT_FLAG] : [],
        status: "review",
        error: null,
      });
    }
    await withTenant(d.db, tenantId, (tx) =>
      logActivity(tx, {
        tenantId,
        action: "model.call",
        targetType: "scribe_note",
        targetId: noteId,
        model: r.model,
        promptTokens: r.usage.promptTokens,
        completionTokens: r.usage.completionTokens,
        costUsd: r.usage.costUsd ?? undefined,
        detail: { use: "scribe" },
      }),
    );
  } catch (e) {
    log.warn("scribe job failed", { note: noteId, error: (e as Error).message });
    await set({ status: "failed", error: (e as Error).message.slice(0, 500) });
  }
}

/** The clinical template's sections: SOAP plus the medicines and doses it mentions, for checking against the recording. */
export function soapSections(soap: { subjective: string; objective: string; assessment: string; plan: string }) {
  const out: NoteSection[] = [
    { title: "Subjective", body: soap.subjective },
    { title: "Objective", body: soap.objective },
    { title: "Assessment", body: soap.assessment },
    { title: "Plan", body: soap.plan },
  ];
  out.push({ title: "Medicines and doses", body: medicinesList(out.map((x) => x.body).join("\n")) });
  return out;
}

/** A note's template: a built-in one, or the workspace's custom one ("custom:<id>"). */
async function noteTemplate(db: Db, tenantId: string, id: string): Promise<NoteTemplate> {
  if (!id.startsWith("custom:")) return templateById(id);
  const rows = await withTenant(db, tenantId, (tx) =>
    tx
      .select()
      .from(scribeTemplates)
      .where(and(eq(scribeTemplates.tenantId, tenantId), eq(scribeTemplates.id, id.slice(7)))),
  );
  return templateById(id, rows);
}

/** Delete audio past its delete time (7 days by default), for every tenant. */
export async function deleteDueAudio(d: Pick<ScribeDeps, "db" | "files">, rows: { id: string; tenant_id: string }[]) {
  for (const r of rows) {
    await withTenant(d.db, r.tenant_id, async (tx) => {
      const [n] = await tx
        .select()
        .from(scribeNotes)
        .where(and(eq(scribeNotes.tenantId, r.tenant_id), eq(scribeNotes.id, r.id)));
      if (!n?.audioKey) return;
      await d.files.delete(r.tenant_id, n.audioKey);
      await tx
        .update(scribeNotes)
        .set({ audioKey: null, updatedAt: new Date() })
        .where(and(eq(scribeNotes.tenantId, r.tenant_id), eq(scribeNotes.id, r.id)));
      await logActivity(tx, {
        tenantId: r.tenant_id,
        action: "scribe.audio.deleted",
        targetType: "scribe_note",
        targetId: r.id,
        detail: { reason: "retention" },
      });
    });
  }
}

/** Delete the parts of chunked uploads nobody finished (expired_uploads(): open past their expiry, any tenant). */
export async function deleteExpiredUploads(
  d: Pick<ScribeDeps, "db" | "files">,
  rows: { id: string; tenant_id: string }[],
) {
  for (const r of rows) {
    await d.files.delete(r.tenant_id, uploadPartKey(r.tenant_id, r.id, 0));
    await withTenant(d.db, r.tenant_id, (tx) =>
      tx
        .update(uploads)
        .set({ status: "aborted" })
        .where(and(eq(uploads.tenantId, r.tenant_id), eq(uploads.id, r.id))),
    );
  }
}

/** Delete the pieces of "Record now" sessions abandoned for a day (expired_live_sessions(), any tenant). */
export async function deleteExpiredLiveSessions(
  d: Pick<ScribeDeps, "db" | "files">,
  rows: { id: string; tenant_id: string }[],
) {
  for (const r of rows) {
    await d.files.delete(r.tenant_id, scribeLiveChunkKey(r.tenant_id, r.id, 0));
    await withTenant(d.db, r.tenant_id, (tx) =>
      tx
        .update(scribeLiveSessions)
        .set({ status: "discarded", liveText: {}, updatedAt: new Date() })
        .where(and(eq(scribeLiveSessions.tenantId, r.tenant_id), eq(scribeLiveSessions.id, r.id))),
    );
  }
}

/**
 * At most `max` jobs at a time through the speech-to-text server (STT_MAX_CONCURRENT, default 1: the service shares
 * the CPU with everything else); the rest wait their turn in order.
 */
export function limitConcurrency(max: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((r) => waiting.push(r));
    else active++;
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}
