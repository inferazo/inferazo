import { scribeAudioKey, scribeLiveChunkKey } from "@inferazo/core";
import { logActivity, scribeLiveSessions, type Tx, withTenant } from "@inferazo/db";
import { transcribe } from "@inferazo/scribe";
import { and, desc, eq, sql } from "drizzle-orm";
import { assertId } from "./bots";
import type { TenantContext } from "./context";
import { HttpError, notFound } from "./http";
import {
  assertCanAddRecording,
  checkTemplate,
  createScribeNote,
  MAX_AUDIO_BYTES,
  noteTitle,
  publicNote,
} from "./scribe";
import { db, files } from "./services";
import { sttUrl } from "./speech-to-text";

/**
 * Scribe "Record now" (docs/meetings.md): an in-person meeting recorded in the browser or on a phone, sent to the
 * server in numbered pieces while it records, so nothing is lost if the tab or the connection drops. The browser keeps
 * each piece until the server has it; after a dropped connection it asks which pieces arrived (GET) and resends the
 * rest. Finishing joins the pieces in order into a normal scribe note's audio, and the note is written as usual.
 *
 * Live rough transcript: alongside, the browser makes a short self-contained clip every ~20 seconds (a second
 * recorder on the same microphone) and sends it to /preview; it is transcribed and dropped (never stored). When the
 * speech service takes longer than the clip lasts it can't keep up, so the live transcript switches itself off for
 * this session and says why; the note is still written after. SCRIBE_LIVE_TRANSCRIPT=0 switches it off everywhere.
 */
export const LIVE_PIECE_MAX = 8 * 1024 * 1024;
export const LIVE_PIECES_MAX = 5000;
export const LIVE_PREVIEW_MAX = 4 * 1024 * 1024;
const MIME = /^(audio|video)\/(webm|ogg|mp4|mpeg|aac|x-m4a)$/;

type Session = typeof scribeLiveSessions.$inferSelect;

export function liveTranscriptOn(env = process.env) {
  return env.SCRIBE_LIVE_TRANSCRIPT !== "0";
}

function publicSession(s: Session) {
  const text = Object.entries(s.liveText)
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([, t]) => t)
    .filter(Boolean)
    .join(" ");
  return {
    id: s.id,
    title: s.title,
    template: s.template,
    mime: s.mime,
    status: s.status,
    received: [...s.chunksDone].sort((a, b) => a - b),
    bytes: s.bytes,
    liveText: text,
    liveTranscript: liveTranscriptOn() && !s.liveOff,
    liveOff: s.liveOff,
    noteId: s.noteId,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

async function own(tx: Tx, ctx: TenantContext, id: string) {
  assertId(id);
  const [s] = await tx
    .select()
    .from(scribeLiveSessions)
    .where(
      and(
        eq(scribeLiveSessions.tenantId, ctx.tenantId),
        eq(scribeLiveSessions.id, id),
        eq(scribeLiveSessions.createdBy, ctx.userId),
      ),
    );
  if (!s) throw notFound();
  return s;
}

async function openOwn(tx: Tx, ctx: TenantContext, id: string) {
  const s = await own(tx, ctx, id);
  if (s.status !== "open") throw new HttpError(409, "This recording is already finished", "closed");
  return s;
}

/** Start: the person confirms everyone agreed to be recorded (the same consent as an upload). */
export async function startLive(
  ctx: TenantContext,
  b: { title?: unknown; template?: unknown; mime?: unknown; consent?: unknown },
) {
  if (b.consent !== true && b.consent !== "yes")
    throw new HttpError(400, "Confirm everyone being recorded agreed to it", "consent");
  const mime = String(b.mime ?? "audio/webm")
    .split(";")[0]!
    .trim()
    .toLowerCase();
  if (!MIME.test(mime)) throw new HttpError(415, "This browser records in a format Scribe can't take");
  await assertCanAddRecording(ctx);
  const template = await checkTemplate(ctx, b.template);
  const id = crypto.randomUUID();
  const now = new Date();
  const [s] = await withTenant(db(), ctx.tenantId, async (tx) => {
    const rows = await tx
      .insert(scribeLiveSessions)
      .values({
        id,
        tenantId: ctx.tenantId,
        createdBy: ctx.userId,
        title: noteTitle(b.title),
        template: template.id,
        mime,
        consentAt: now,
      })
      .returning();
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "scribe.live_start",
      targetType: "scribe_live",
      targetId: id,
      detail: { template: template.id, consent: "everyone agreed", at: now.toISOString() },
    });
    return rows;
  });
  return publicSession(s!);
}

/** This person's recordings still open (a tab that was closed mid-recording can finish or discard them). */
export async function listLive(ctx: TenantContext) {
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(scribeLiveSessions)
      .where(
        and(
          eq(scribeLiveSessions.tenantId, ctx.tenantId),
          eq(scribeLiveSessions.createdBy, ctx.userId),
          eq(scribeLiveSessions.status, "open"),
        ),
      )
      .orderBy(desc(scribeLiveSessions.createdAt))
      .limit(10),
  );
  return rows.map(publicSession);
}

export async function getLive(ctx: TenantContext, id: string) {
  return publicSession(await withTenant(db(), ctx.tenantId, (tx) => own(tx, ctx, id)));
}

/** One piece. Sending a piece again is harmless (it is written again, counted once). */
export async function putPiece(ctx: TenantContext, id: string, n: number, data: Uint8Array) {
  if (!Number.isInteger(n) || n < 0 || n >= LIVE_PIECES_MAX) throw new HttpError(400, "Bad piece number");
  if (data.length === 0) throw new HttpError(400, "Empty piece");
  if (data.length > LIVE_PIECE_MAX) throw new HttpError(413, "Piece too big");
  const s = await withTenant(db(), ctx.tenantId, (tx) => openOwn(tx, ctx, id));
  if (s.bytes + data.length > MAX_AUDIO_BYTES)
    throw new HttpError(413, "Recordings up to 60 minutes / 500 MB", "too_large");
  await files().put(ctx.tenantId, scribeLiveChunkKey(ctx.tenantId, id, n), data);
  const [u] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .update(scribeLiveSessions)
      .set({
        bytes: sql`CASE WHEN ${scribeLiveSessions.chunksDone} @> ${JSON.stringify([n])}::jsonb THEN ${scribeLiveSessions.bytes} ELSE ${scribeLiveSessions.bytes} + ${data.length} END`,
        chunksDone: sql`CASE WHEN ${scribeLiveSessions.chunksDone} @> ${JSON.stringify([n])}::jsonb THEN ${scribeLiveSessions.chunksDone} ELSE ${scribeLiveSessions.chunksDone} || ${JSON.stringify([n])}::jsonb END`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(scribeLiveSessions.tenantId, ctx.tenantId),
          eq(scribeLiveSessions.id, id),
          eq(scribeLiveSessions.status, "open"),
        ),
      )
      .returning({ chunksDone: scribeLiveSessions.chunksDone }),
  );
  if (!u) throw new HttpError(409, "This recording is already finished", "closed");
  return { received: u.chunksDone.length };
}

let previewing = 0;

/**
 * A short self-contained clip for the live transcript: transcribed and dropped. `seconds` is how long the clip lasts;
 * when transcribing takes longer than that, the live transcript is switched off for this session (with the reason).
 */
export async function previewClip(ctx: TenantContext, id: string, n: number, seconds: number, data: Uint8Array) {
  if (!liveTranscriptOn())
    return { text: "", liveTranscript: false, liveOff: "The live transcript is off on this server" };
  if (!Number.isInteger(n) || n < 0 || n >= LIVE_PIECES_MAX) throw new HttpError(400, "Bad clip number");
  if (data.length === 0 || data.length > LIVE_PREVIEW_MAX) throw new HttpError(413, "Clip too big");
  const s = await withTenant(db(), ctx.tenantId, (tx) => openOwn(tx, ctx, id));
  if (s.liveOff) return { text: "", liveTranscript: false, liveOff: s.liveOff };
  const max = Math.max(1, Number(process.env.STT_MAX_CONCURRENT ?? 1) || 1);
  // The speech service is busy (notes being written, another live meeting): skip this clip rather than queue it.
  if (previewing >= max) return { text: "", skipped: true, liveTranscript: true, liveOff: null };
  previewing++;
  const len = Math.min(120, Math.max(5, Number(seconds) || 20));
  const t0 = Date.now();
  let text = "";
  let off: string | null = null;
  try {
    const t = await transcribe(
      {
        url: sttUrl(),
        apiKey: process.env.STT_API_KEY || undefined,
        model: process.env.STT_MODEL,
        timeoutMs: len * 2000,
        language: "auto",
      },
      data,
      `clip-${n}.${s.mime.split("/")[1] === "mp4" ? "m4a" : (s.mime.split("/")[1] ?? "webm")}`,
      s.mime,
    );
    text = t.text.slice(0, 4000);
    if (Date.now() - t0 > len * 1000)
      off =
        "The speech service here is slower than real time, so the live transcript stopped. The full note is still written when you finish.";
  } catch (e) {
    off = `The live transcript stopped (${(e as Error).message.slice(0, 120)}). The full note is still written when you finish.`;
  } finally {
    previewing--;
  }
  // live_text is sealed, so the database can't merge into it: read it under a row lock, add this piece, write it back.
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const where = and(eq(scribeLiveSessions.tenantId, ctx.tenantId), eq(scribeLiveSessions.id, id));
    const [cur] = await tx
      .select({ liveText: scribeLiveSessions.liveText })
      .from(scribeLiveSessions)
      .where(where)
      .for("update");
    if (!cur) return;
    await tx
      .update(scribeLiveSessions)
      .set({
        liveText: { ...(cur.liveText ?? {}), [String(n)]: text },
        ...(off ? { liveOff: off } : {}),
        updatedAt: new Date(),
      })
      .where(where);
  });
  return { text, liveTranscript: !off, liveOff: off, ms: Date.now() - t0 };
}

/**
 * Finish: `count` is how many pieces the browser made; any it has not delivered are named (409) so it can resend
 * them. Without `count` (the tab was lost), the note is made from what arrived. The pieces are joined in order into
 * the note's audio and deleted; the live text is dropped (the note's transcript replaces it).
 */
export async function finishLive(ctx: TenantContext, id: string, b: { count?: unknown }) {
  const s = await withTenant(db(), ctx.tenantId, (tx) => openOwn(tx, ctx, id));
  const done = [...s.chunksDone].sort((a, x) => a - x);
  if (b.count !== undefined) {
    const count = Number(b.count);
    if (!Number.isInteger(count) || count < 0 || count > LIVE_PIECES_MAX) throw new HttpError(400, "Bad count");
    const have = new Set(done);
    const missing = Array.from({ length: count }, (_, i) => i).filter((i) => !have.has(i));
    if (missing.length) return { missing };
  }
  if (!done.length || s.bytes < 500) throw new HttpError(400, "Nothing was recorded");
  // Claim it first, so a double click or a retry can't make two notes.
  const claimed = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .update(scribeLiveSessions)
      .set({ status: "finishing", updatedAt: new Date() })
      .where(
        and(
          eq(scribeLiveSessions.tenantId, ctx.tenantId),
          eq(scribeLiveSessions.id, id),
          eq(scribeLiveSessions.status, "open"),
        ),
      )
      .returning({ id: scribeLiveSessions.id }),
  );
  if (!claimed.length) throw new HttpError(409, "This recording is already finished", "closed");
  const noteId = crypto.randomUUID();
  const key = scribeAudioKey(ctx.tenantId, noteId);
  try {
    let size = 0;
    for (const n of done) {
      const piece = await files().get(ctx.tenantId, scribeLiveChunkKey(ctx.tenantId, id, n));
      if (size === 0) await files().put(ctx.tenantId, key, piece);
      else await files().append(ctx.tenantId, key, piece);
      size += piece.length;
    }
    const sub = s.mime.split("/")[1] ?? "webm";
    const note = await createScribeNote(ctx, {
      id: noteId,
      title: s.title,
      source: "record",
      filename: `recording.${sub === "mp4" ? "m4a" : sub}`,
      mime: s.mime,
      size,
      template: s.template,
    });
    await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .update(scribeLiveSessions)
        .set({ status: "finished", noteId, liveText: {}, updatedAt: new Date() })
        .where(and(eq(scribeLiveSessions.tenantId, ctx.tenantId), eq(scribeLiveSessions.id, id))),
    );
    await files().delete(ctx.tenantId, scribeLiveChunkKey(ctx.tenantId, id, 0));
    return { note: publicNote(note), pieces: done.length, complete: b.count !== undefined };
  } catch (e) {
    await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .update(scribeLiveSessions)
        .set({ status: "open" })
        .where(and(eq(scribeLiveSessions.tenantId, ctx.tenantId), eq(scribeLiveSessions.id, id))),
    );
    throw e;
  }
}

/** Throw a recording away (its pieces are deleted at once). */
export async function discardLive(ctx: TenantContext, id: string) {
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await openOwn(tx, ctx, id);
    await tx
      .update(scribeLiveSessions)
      .set({ status: "discarded", liveText: {}, updatedAt: new Date() })
      .where(and(eq(scribeLiveSessions.tenantId, ctx.tenantId), eq(scribeLiveSessions.id, id)));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "scribe.live_discard",
      targetType: "scribe_live",
      targetId: id,
    });
  });
  await files().delete(ctx.tenantId, scribeLiveChunkKey(ctx.tenantId, id, 0));
}
