import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { assertOnprem, revokeAllRemoteSessions } from "@/lib/server/remote-access";

export const dynamic = "force-dynamic";

/** Revoke all remote sessions: everyone signed in from outside is signed out now. */
export const DELETE = handle(async (req) => {
  assertOnprem();
  const ctx = await requireTenant(req, ADMIN_ROLES);
  return json(await revokeAllRemoteSessions(ctx));
});
