import { invitation, logActivity, member, user, withTenant } from "@inferazo/db";
import { and, eq, sql } from "drizzle-orm";
import type { TenantContext } from "./context";
import { HttpError } from "./http";
import { db } from "./services";

/** Membership rows are read only through the caller's tenant id, so guessed ids from another tenant are 404. */
export async function memberOfTenant(ctx: TenantContext, memberId: string) {
  const [m] = await db()
    .select({ id: member.id, userId: member.userId, role: member.role, email: user.email })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(and(eq(member.id, memberId), eq(member.organizationId, ctx.tenantId)));
  if (!m) throw new HttpError(404, "Not found");
  return m;
}

/** How many owners the workspace has. */
export async function ownerCount(tenantId: string): Promise<number> {
  const [r] = await db()
    .select({ n: sql<number>`count(*)::int` })
    .from(member)
    .where(and(eq(member.organizationId, tenantId), eq(member.role, "owner")));
  return r?.n ?? 0;
}

/**
 * A workspace always keeps an owner: the last one can't be demoted or removed (by themselves or anyone), and only an
 * owner may change or remove another owner.
 */
export async function assertOwnerChangeAllowed(
  ctx: TenantContext,
  target: { role: string; email: string },
  change: "demote" | "remove",
) {
  if (target.role !== "owner") return;
  if (ctx.role !== "owner") throw new HttpError(403, "Only an owner can change or remove another owner");
  if ((await ownerCount(ctx.tenantId)) <= 1) {
    throw new HttpError(
      400,
      `${target.email} is the only owner, so they can't be ${change === "demote" ? "made an admin or member" : "removed"}. Make someone else an owner first.`,
      "last_owner",
    );
  }
}

export async function invitationOfTenant(ctx: TenantContext, id: string) {
  const [i] = await db()
    .select()
    .from(invitation)
    .where(and(eq(invitation.id, id), eq(invitation.organizationId, ctx.tenantId)));
  if (!i) throw new HttpError(404, "Not found");
  return i;
}

export async function audit(
  ctx: TenantContext,
  action: string,
  targetType: string,
  targetId: string,
  detail: Record<string, unknown>,
) {
  await withTenant(db(), ctx.tenantId, (tx) =>
    logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action,
      targetType,
      targetId,
      detail,
    }),
  );
  ctx.log.info(action, { target_id: targetId });
}

export function betterAuthError(e: unknown): HttpError {
  const err = e as { status?: string | number; statusCode?: number; message?: string; body?: { message?: string } };
  const status = typeof err.statusCode === "number" ? err.statusCode : 400;
  return new HttpError(status >= 400 && status < 500 ? status : 400, err.body?.message ?? err.message ?? "Not allowed");
}
