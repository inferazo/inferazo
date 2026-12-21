import { scribeAudioKey } from "@inferazo/core";
import { scribeNotes, withTenant } from "@inferazo/db";
import { and, desc, eq } from "drizzle-orm";
import { assertId } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { safeFilename } from "@/lib/server/documents";
import { HttpError, handle, json } from "@/lib/server/http";
import {
  assertCanAddRecording,
  checkRecording,
  checkTemplate,
  createScribeNote,
  noteTitle,
  publicNote,
} from "@/lib/server/scribe";
import { db, files } from "@/lib/server/services";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(scribeNotes)
      .where(and(eq(scribeNotes.tenantId, ctx.tenantId), eq(scribeNotes.createdBy, ctx.userId)))
      .orderBy(desc(scribeNotes.createdAt))
      .limit(100),
  );
  return json({ notes: rows.map(publicNote) });
});

/**
 * Upload a recording made in the browser (one request; it stays well under the proxy's 50 MB body limit). Uploaded
 * files of any size go through the chunked upload instead (POST /api/uploads with kind "scribe"). The clinician must
 * confirm everyone being recorded agreed to it. The audio is stored under the tenant's prefix, transcribed on this
 * server's STT by the worker, and deleted after 7 days (sooner on request).
 */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const form = await req.formData().catch(() => {
    throw new HttpError(400, "Send the recording as multipart form data");
  });
  const file = form.get("file");
  if (!(file instanceof File)) throw new HttpError(400, "No recording in the upload");
  const { filename, mime } = checkRecording({
    filename: safeFilename(file.name || "recording.webm"),
    mime: file.type,
    size: file.size,
    consent: form.get("consent"),
  });
  await assertCanAddRecording(ctx);
  const template = await checkTemplate(ctx, form.get("template"));
  const id = crypto.randomUUID();
  assertId(id);
  await files().put(ctx.tenantId, scribeAudioKey(ctx.tenantId, id), new Uint8Array(await file.arrayBuffer()));
  const row = await createScribeNote(ctx, {
    id,
    title: noteTitle(form.get("title")),
    source: form.get("source") === "record" ? "record" : "upload",
    filename,
    mime,
    size: file.size,
    template: template.id,
  });
  return json({ note: publicNote(row) }, 201);
});
