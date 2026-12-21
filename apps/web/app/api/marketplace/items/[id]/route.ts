import { libraryItems, logActivity, withTenant } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json, notFound } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/** Remove a shared or community item from the Library (what was installed from it stays). Admins only. */
export const DELETE = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound();
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const [r] = await tx
      .delete(libraryItems)
      .where(and(eq(libraryItems.tenantId, ctx.tenantId), eq(libraryItems.id, id)))
      .returning();
    if (!r) throw notFound();
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "library.remove",
      targetType: "library_item",
      targetId: id,
      detail: { name: r.name },
    });
  });
  return json({ ok: true });
});
