import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { assertOnprem, revokeDevice } from "@/lib/server/remote-access";

export const dynamic = "force-dynamic";

/** Revoke a device (or cancel its unused link): its remote sessions end now. */
export const DELETE = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  assertOnprem();
  const ctx = await requireTenant(req, ADMIN_ROLES);
  return json(await revokeDevice(ctx, (await params).id));
});
