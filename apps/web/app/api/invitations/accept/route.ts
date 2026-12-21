import { getAuth } from "@inferazo/auth";
import { logActivity, withTenant } from "@inferazo/db";
import { getSession } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

export const POST = handle(async (req) => {
  const s = await getSession(req.headers);
  if (!s) throw new HttpError(401, "Sign in first");
  const { id } = await readJson<{ id?: string }>(req);
  if (!id) throw new HttpError(400, "Missing invitation id");
  const auth = getAuth();
  let res: { member?: { organizationId: string; role: string } } | null;
  try {
    res = (await auth.api.acceptInvitation({ headers: req.headers, body: { invitationId: id } })) as typeof res;
  } catch (e) {
    throw new HttpError(400, (e as Error).message || "This invitation can't be accepted");
  }
  const orgId = res?.member?.organizationId;
  if (!orgId) throw new HttpError(400, "This invitation can't be accepted");
  await auth.api.setActiveOrganization({ headers: req.headers, body: { organizationId: orgId } });
  await withTenant(db(), orgId, (tx) =>
    logActivity(tx, {
      tenantId: orgId,
      actorId: s.user.id,
      actorEmail: s.user.email,
      action: "member.join",
      detail: { role: res?.member?.role },
    }),
  );
  return json({ tenantId: orgId });
});
