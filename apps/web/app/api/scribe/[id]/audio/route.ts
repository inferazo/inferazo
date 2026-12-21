import { logActivity, scribeNotes, withTenant } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { assertId } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { handle, json, notFound } from "@/lib/server/http";
import { ownNote } from "@/lib/server/scribe";
import { db, files } from "@/lib/server/services";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** Play the recording back while reviewing (until it is deleted). */
export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  const n = await withTenant(db(), ctx.tenantId, (tx) => ownNote(tx, ctx, id));
  if (!n.audioKey) throw notFound();
  // Read from disk as it is sent: an uploaded video can be hundreds of MB until the worker keeps only its sound.
  const body = await files().blob(ctx.tenantId, n.audioKey, n.mime);
  return new Response(body, {
    headers: { "content-type": n.mime, "cache-control": "private, no-store", "x-content-type-options": "nosniff" },
  });
});

/** Delete the recording now (the note and transcript stay). */
export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const n = await ownNote(tx, ctx, id);
    if (n.status === "transcribing") return;
    if (n.audioKey) await files().delete(ctx.tenantId, n.audioKey);
    await tx
      .update(scribeNotes)
      .set({ audioKey: null, audioDeleteAt: null, updatedAt: new Date() })
      .where(and(eq(scribeNotes.tenantId, ctx.tenantId), eq(scribeNotes.id, id)));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "scribe.audio.deleted",
      targetType: "scribe_note",
      targetId: id,
      detail: { reason: "clinician" },
    });
  });
  return json({ ok: true });
});
