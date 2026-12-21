import { libraryItems, logActivity, withTenant } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, notFound, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/** An admin approves a shared item (then everyone sees it and admins can install it) or rejects it. */
export const POST = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound();
  const input = await readJson<{ decision?: unknown; note?: unknown }>(req);
  if (input.decision !== "approve" && input.decision !== "reject")
    throw new HttpError(400, "decision must be approve or reject");
  const status = input.decision === "approve" ? "approved" : "rejected";
  const row = await withTenant(db(), ctx.tenantId, async (tx) => {
    const [r] = await tx
      .update(libraryItems)
      .set({
        status,
        reviewedBy: ctx.userId,
        reviewedAt: new Date(),
        reviewNote: typeof input.note === "string" ? input.note.slice(0, 500) : null,
      })
      .where(and(eq(libraryItems.tenantId, ctx.tenantId), eq(libraryItems.id, id), eq(libraryItems.status, "pending")))
      .returning();
    if (!r) {
      const [exists] = await tx
        .select({ status: libraryItems.status })
        .from(libraryItems)
        .where(and(eq(libraryItems.tenantId, ctx.tenantId), eq(libraryItems.id, id)));
      if (!exists) throw notFound();
      throw new HttpError(409, `Already ${exists.status}`, "decided");
    }
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: status === "approved" ? "library.approve" : "library.reject",
      targetType: "library_item",
      targetId: id,
      detail: { name: r.name },
    });
    return r;
  });
  return json({ item: { id: row.id, status: row.status } });
});
