import { getAuth, ROLES } from "@inferazo/auth";
import { chats, deleteAllMemories, memoryPrefs, withTenant } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { assertOwnerChangeAllowed, audit, betterAuthError, memberOfTenant } from "@/lib/server/admin";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const PATCH = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const m = await memberOfTenant(ctx, (await params).id);
  const { role } = await readJson<{ role?: string }>(req);
  if (!role || !(ROLES as readonly string[]).includes(role))
    throw new HttpError(400, "Role must be owner, admin or member");
  if (role === "owner" && ctx.role !== "owner") throw new HttpError(403, "Only an owner can make someone an owner");
  if (role === m.role) return json({ ok: true });
  if (role !== "owner") await assertOwnerChangeAllowed(ctx, m, "demote");
  try {
    await getAuth().api.updateMemberRole({
      headers: req.headers,
      body: { memberId: m.id, role: role as "owner" | "admin" | "member", organizationId: ctx.tenantId },
    });
  } catch (e) {
    throw betterAuthError(e);
  }
  await audit(ctx, "admin.role_change", "member", m.id, { email: m.email, from: m.role, to: role });
  return json({ ok: true });
});

export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const m = await memberOfTenant(ctx, (await params).id);
  if (m.userId === ctx.userId) throw new HttpError(400, "You can't remove yourself");
  await assertOwnerChangeAllowed(ctx, m, "remove");
  // S.removeuser: their chats are kept (deleted later by the retention rules) or deleted now; documents they
  // added stay, and the activity log keeps their history.
  const chatsChoice = new URL(req.url).searchParams.get("chats") ?? "keep";
  if (chatsChoice !== "keep" && chatsChoice !== "delete") throw new HttpError(400, "chats must be keep or delete");
  try {
    await getAuth().api.removeMember({
      headers: req.headers,
      body: { memberIdOrEmail: m.id, organizationId: ctx.tenantId },
    });
  } catch (e) {
    throw betterAuthError(e);
  }
  // Their memories are personal and nobody else may read them, so they go with the person in either case.
  const memoriesDeleted = await withTenant(db(), ctx.tenantId, async (tx) => {
    const n = await deleteAllMemories(tx, ctx.tenantId, { type: "user", id: m.userId });
    await tx
      .delete(memoryPrefs)
      .where(
        and(
          eq(memoryPrefs.tenantId, ctx.tenantId),
          eq(memoryPrefs.ownerType, "user"),
          eq(memoryPrefs.ownerId, m.userId),
        ),
      );
    return n;
  });
  let chatsDeleted = 0;
  if (chatsChoice === "delete") {
    const gone = await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .delete(chats)
        .where(and(eq(chats.tenantId, ctx.tenantId), eq(chats.userId, m.userId)))
        .returning({ id: chats.id }),
    );
    chatsDeleted = gone.length;
  }
  await audit(ctx, "admin.member_remove", "member", m.id, {
    email: m.email,
    role: m.role,
    chats: chatsChoice,
    chatsDeleted,
    memoriesDeleted,
  });
  return json({ ok: true, chatsDeleted });
});
