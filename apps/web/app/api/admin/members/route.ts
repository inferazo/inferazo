import { invitation, member, user } from "@inferazo/db";
import { and, asc, eq } from "drizzle-orm";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const members = await db()
    .select({
      id: member.id,
      userId: member.userId,
      role: member.role,
      createdAt: member.createdAt,
      email: user.email,
      name: user.name,
    })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(eq(member.organizationId, ctx.tenantId))
    .orderBy(asc(member.createdAt));
  const invitations = await db()
    .select({ id: invitation.id, email: invitation.email, role: invitation.role, expiresAt: invitation.expiresAt })
    .from(invitation)
    .where(and(eq(invitation.organizationId, ctx.tenantId), eq(invitation.status, "pending")));
  return json({ members, invitations, me: ctx.userId, myRole: ctx.role });
});
