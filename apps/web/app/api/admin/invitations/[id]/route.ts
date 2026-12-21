import { getAuth } from "@inferazo/auth";
import { audit, betterAuthError, invitationOfTenant } from "@/lib/server/admin";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const inv = await invitationOfTenant(ctx, (await params).id);
  try {
    await getAuth().api.cancelInvitation({ headers: req.headers, body: { invitationId: inv.id } });
  } catch (e) {
    throw betterAuthError(e);
  }
  await audit(ctx, "admin.invite_cancel", "invitation", inv.id, { email: inv.email });
  return json({ ok: true });
});
