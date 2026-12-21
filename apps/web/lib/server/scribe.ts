import { enqueueJob } from "@inferazo/bots/web";
import { scribeAudioKey } from "@inferazo/core";
import { logActivity, packInstalls, scribeNotes, scribeTemplates, type Tx, withTenant } from "@inferazo/db";
import {
  availableTemplates,
  DEFAULT_TEMPLATE,
  type NoteSection,
  type NoteTemplate,
  templateById,
} from "@inferazo/scribe/templates";
import { and, desc, eq } from "drizzle-orm";
import { assertId } from "./bots";
import { ADMIN_ROLES, type TenantContext } from "./context";
import { HttpError, notFound } from "./http";
import { db } from "./services";
import { assertTrialActive, getSettings } from "./tenants";

/**
 * Audio a browser records (webm/ogg/mp4) or a clinician uploads (wav/mp3/m4a/flac), and videos (mp4/mov/webm/mkv):
 * the worker keeps only a video's sound track (16 kHz mono) before transcribing it.
 */
export const AUDIO_EXT = /\.(wav|mp3|m4a|mp4|m4v|mov|mkv|webm|ogg|oga|flac|aac)$/i;
/** One plain sentence for both limits; the size is checked in the browser first, the length on the worker. */
export const SCRIBE_LIMITS = "Files up to 60 minutes / 500 MB";
export const MAX_AUDIO_BYTES = 500 * 1024 * 1024;
export const AUDIO_KEEP_DAYS = 7;

/**
 * A note is visible only to the person who recorded it. Admins manage the workspace
 * but do not read others' notes (a consultation, a client call); the activity log still shows that notes were made and approved.
 */
export async function ownNote(tx: Tx, ctx: TenantContext, id: string) {
  const [n] = await tx
    .select()
    .from(scribeNotes)
    .where(and(eq(scribeNotes.tenantId, ctx.tenantId), eq(scribeNotes.id, id), eq(scribeNotes.createdBy, ctx.userId)));
  if (!n) throw notFound();
  return n;
}

/** The note's sections; notes written before templates only have the four SOAP fields. */
export function noteSections(n: typeof scribeNotes.$inferSelect): NoteSection[] | null {
  if (n.sections) return n.sections;
  if (!n.note) return null;
  return [
    { title: "Subjective", body: n.note.subjective },
    { title: "Objective", body: n.note.objective },
    { title: "Assessment", body: n.note.assessment },
    { title: "Plan", body: n.note.plan },
  ];
}

export function publicNote(n: typeof scribeNotes.$inferSelect) {
  const { audioKey, note: _soap, ...rest } = n;
  return { ...rest, sections: noteSections(n), hasAudio: !!audioKey };
}

/**
 * The note templates this person may pick: the general ones, those the workspace's switched-on packs add
 * (Clinical notes / Clinic: clinical consultation; Law firm: legal client interview), and the workspace's own.
 * `last` is the template of this person's latest note, so the picker remembers their choice.
 */
export async function scribeTemplateChoices(ctx: TenantContext) {
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const packs = await tx
      .select({ id: packInstalls.packId })
      .from(packInstalls)
      .where(eq(packInstalls.tenantId, ctx.tenantId));
    const custom = await tx
      .select({ id: scribeTemplates.id, name: scribeTemplates.name, instructions: scribeTemplates.instructions })
      .from(scribeTemplates)
      .where(eq(scribeTemplates.tenantId, ctx.tenantId))
      .orderBy(scribeTemplates.createdAt);
    const [lastNote] = await tx
      .select({ template: scribeNotes.template })
      .from(scribeNotes)
      .where(and(eq(scribeNotes.tenantId, ctx.tenantId), eq(scribeNotes.createdBy, ctx.userId)))
      .orderBy(desc(scribeNotes.createdAt))
      .limit(1);
    const templates = availableTemplates(
      packs.map((p) => p.id),
      custom,
    );
    const last = templates.some((t) => t.id === lastNote?.template) ? lastNote!.template : DEFAULT_TEMPLATE;
    return {
      templates,
      custom,
      last,
      canManage: (ADMIN_ROLES as readonly string[]).includes(ctx.role),
    };
  });
}

/** A template id the person may use for a new recording (an unknown or unavailable one is refused). */
export async function checkTemplate(ctx: TenantContext, id: unknown): Promise<NoteTemplate> {
  if (id === undefined || id === null || id === "") return templateById(DEFAULT_TEMPLATE);
  const { templates } = await scribeTemplateChoices(ctx);
  const t = templates.find((x) => x.id === id);
  if (!t) throw new HttpError(400, "Pick a note template from the list", "template");
  return t;
}

/** New recordings need an active trial. Scribe is built in (always on); notes already made stay readable either way. */
export async function assertCanAddRecording(ctx: TenantContext) {
  await withTenant(db(), ctx.tenantId, async (tx) => assertTrialActive(await getSettings(tx, ctx.tenantId)));
}

/** What the browser sends about a recording, checked before any of it is stored. */
export function checkRecording(i: { filename: string; mime: string; size: number; consent: unknown }) {
  if (i.consent !== "yes" && i.consent !== true)
    throw new HttpError(400, "Confirm everyone being recorded agreed to it", "consent");
  if (!(i.size > 0)) throw new HttpError(400, "The recording is empty");
  if (i.size > MAX_AUDIO_BYTES) throw new HttpError(413, SCRIBE_LIMITS, "too_large");
  const mime = (i.mime || "application/octet-stream").split(";")[0]!;
  let filename = i.filename;
  if (!AUDIO_EXT.test(filename)) {
    const sub = mime.split("/")[1] ?? "";
    if (/^audio\/|^video\/(webm|mp4|quicktime|x-matroska)$/.test(mime))
      filename = `${filename}.${{ quicktime: "mov", "x-matroska": "mkv" }[sub] ?? sub}`;
    else throw new HttpError(415, "Upload an audio or video file (wav, mp3, m4a, ogg, flac, mp4, mov, webm or mkv)");
  }
  return { filename, mime };
}

/**
 * Store a consultation (already in tenant storage at `audioKey`) as a scribe note, record the consent and the
 * upload in the activity log, and queue the worker's transcription job. Returns the note.
 */
export async function createScribeNote(
  ctx: TenantContext,
  i: {
    id: string;
    title: string;
    source: "record" | "upload";
    filename: string;
    mime: string;
    size: number;
    template?: string;
    /** Words that already exist (a Teams transcript): there is no recording, and the speech step is skipped. */
    transcript?: {
      text: string;
      segments: { start: number; end: number; text: string }[];
      durationS: number;
      model: string;
    };
  },
) {
  assertId(i.id);
  const now = new Date();
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const [n] = await tx
      .insert(scribeNotes)
      .values({
        id: i.id,
        tenantId: ctx.tenantId,
        createdBy: ctx.userId,
        title: i.title,
        template: i.template ?? DEFAULT_TEMPLATE,
        source: i.source,
        consentAt: now,
        filename: i.filename,
        mime: i.mime,
        sizeBytes: i.size,
        ...(i.transcript
          ? {
              transcript: i.transcript.text,
              segments: i.transcript.segments.length ? i.transcript.segments : null,
              sttModel: i.transcript.model,
              durationS: i.transcript.durationS,
              status: "drafting",
              progress: 100,
            }
          : {
              audioKey: scribeAudioKey(ctx.tenantId, i.id),
              audioDeleteAt: new Date(now.getTime() + AUDIO_KEEP_DAYS * 86_400_000),
            }),
      })
      .returning();
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "scribe.consent",
      targetType: "scribe_note",
      targetId: i.id,
      detail: { source: i.source, template: i.template ?? DEFAULT_TEMPLATE, at: now.toISOString() },
    });
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "scribe.upload",
      targetType: "scribe_note",
      targetId: i.id,
      detail: { source: i.source, size: i.size, mime: i.mime },
    });
    await enqueueJob(tx, ctx.tenantId, "scribe", i.id);
    return n!;
  });
}

export function noteTitle(v: unknown): string {
  return (
    String(v ?? "")
      .trim()
      .slice(0, 120) || `Recording ${new Date().toISOString().slice(0, 16).replace("T", " ")}`
  );
}
