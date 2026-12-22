import { getAuth, ROLES, sendInvitationMail } from "@inferazo/auth";
import { audit, betterAuthError } from "@/lib/server/admin";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { assertPlanRoomFor } from "@/lib/server/entitlements";
import { HttpError, handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const body = await readJson<{ email?: string; role?: string }>(req);
  const email = (body.email ?? "").trim().toLowerCase();
  const role = body.role ?? "member";
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, "Enter an email address");
  if (!(ROLES as readonly string[]).includes(role) || role === "owner")
    throw new HttpError(400, "Invite as admin or member");
  await assertPlanRoomFor(ctx.tenantId, "maxSeats");
  let inv: { id: string } | null;
  try {
    inv = (await getAuth().api.createInvitation({
      headers: req.headers,
      body: { email, role: role as "admin" | "member", organizationId: ctx.tenantId },
    })) as { id: string } | null;
  } catch (e) {
    throw betterAuthError(e);
  }
  if (!inv?.id) throw new HttpError(500, "The invitation was not created");
  // Send it here, not in better-auth's hook (which swallows failures): an invite nobody was told about must not sit
  // in the list as "Waiting to join".
  try {
    await sendInvitationMail({
      id: inv.id,
      email,
      role,
      tenantId: ctx.tenantId,
      tenantName: ctx.tenantName,
      inviterEmail: ctx.email,
    });
  } catch (e) {
    ctx.log.warn("invitation email not sent", { error: (e as Error).message });
    await getAuth()
      .api.cancelInvitation({ headers: req.headers, body: { invitationId: inv.id } })
      .catch((err) => ctx.log.warn("unsent invitation not cancelled", { error: (err as Error).message }));
    throw new HttpError(
      502,
      `The invitation email to ${email} could not be sent, so nobody was invited. Check the address.`,
    );
  }
  await audit(ctx, "admin.invite", "invitation", inv.id, { email, role });
  return json({ invitation: inv }, 201);
});
