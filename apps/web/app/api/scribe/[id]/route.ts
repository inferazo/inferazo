import { enqueueJob } from "@inferazo/bots/web";
import { logActivity, scribeNotes, withTenant } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { assertId } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { noteSections, ownNote, publicNote } from "@/lib/server/scribe";
import { db, files } from "@/lib/server/services";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  const n = await withTenant(db(), ctx.tenantId, (tx) => ownNote(tx, ctx, id));
  return json({ note: publicNote(n) });
});

/** The author edits the draft ({sections: [body, ...]} in the note's order, or the title), or asks for a new draft ({retry: true}). */
export const PATCH = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  const i = await readJson<{ title?: string; sections?: unknown[]; retry?: boolean }>(req);
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const n = await ownNote(tx, ctx, id);
    if (i.retry) {
      if (n.status !== "failed" && n.status !== "review") throw new HttpError(409, "This note is still being made");
      if (!n.transcript && !n.audioKey) throw new HttpError(409, "The recording was deleted; nothing to redo");
      const [r] = await tx
        .update(scribeNotes)
        .set({
          status: n.transcript ? "drafting" : "transcribing",
          error: null,
          checkedBy: null,
          checkedAt: null,
          updatedAt: new Date(),
        })
        .where(and(eq(scribeNotes.tenantId, ctx.tenantId), eq(scribeNotes.id, id)))
        .returning();
      await enqueueJob(tx, ctx.tenantId, "scribe", id);
      return r!;
    }
    if (n.status === "approved") throw new HttpError(409, "This note is approved; it can no longer be edited");
    if (n.status !== "review") throw new HttpError(409, "The draft is not ready yet");
    const sections = (noteSections(n) ?? []).map((x) => ({ ...x }));
    const edited: string[] = [];
    sections.forEach((x, k) => {
      const v = i.sections?.[k];
      if (typeof v === "string" && v !== x.body) {
        x.body = v.slice(0, 20_000);
        edited.push(x.title);
      }
    });
    const title = typeof i.title === "string" && i.title.trim() ? i.title.trim().slice(0, 120) : n.title;
    const [r] = await tx
      .update(scribeNotes)
      .set({ sections, title, updatedAt: new Date() })
      .where(and(eq(scribeNotes.tenantId, ctx.tenantId), eq(scribeNotes.id, id)))
      .returning();
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "scribe.edit",
      targetType: "scribe_note",
      targetId: id,
      detail: { sections: edited },
    });
    return r!;
  });
  return json({ note: publicNote(out) });
});

export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const n = await ownNote(tx, ctx, id);
    if (n.audioKey) await files().delete(ctx.tenantId, n.audioKey);
    await tx.delete(scribeNotes).where(and(eq(scribeNotes.tenantId, ctx.tenantId), eq(scribeNotes.id, id)));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "scribe.delete",
      targetType: "scribe_note",
      targetId: id,
      detail: {},
    });
  });
  return json({ ok: true });
});
