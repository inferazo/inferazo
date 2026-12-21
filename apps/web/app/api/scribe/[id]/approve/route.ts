import { logActivity, scribeNotes, withTenant } from "@inferazo/db";
import { CHECKED_LABEL } from "@inferazo/scribe/templates";
import { and, eq } from "drizzle-orm";
import { assertId } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json } from "@/lib/server/http";
import { ownNote, publicNote } from "@/lib/server/scribe";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/** The author ticks "I checked this note" ({checked: true}) and signs it off. Nothing leaves Inferazo; export is a separate step. */
export const POST = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  const body = await req.json().catch(() => ({}));
  const checked = (body as { checked?: unknown })?.checked === true;
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const n = await ownNote(tx, ctx, id);
    if (n.status !== "review") throw new HttpError(409, n.status === "approved" ? "Already approved" : "No draft yet");
    if (!checked) throw new HttpError(400, `Tick "${CHECKED_LABEL}" first`, "unchecked");
    const at = new Date();
    const [r] = await tx
      .update(scribeNotes)
      .set({
        status: "approved",
        approvedBy: ctx.email,
        approvedAt: at,
        checkedBy: ctx.email,
        checkedAt: at,
        updatedAt: at,
      })
      .where(and(eq(scribeNotes.tenantId, ctx.tenantId), eq(scribeNotes.id, id)))
      .returning();
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "scribe.approve",
      targetType: "scribe_note",
      targetId: id,
      detail: { flags: n.flags.length, checked: true },
    });
    return r!;
  });
  return json({ note: publicNote(out) });
});
