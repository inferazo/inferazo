import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { assertOnprem, remoteHealth } from "@/lib/server/remote-access";

export const dynamic = "force-dynamic";

/** Check the path from outside to this server, step by step. */
export const POST = handle(async (req) => {
  assertOnprem();
  const ctx = await requireTenant(req, ADMIN_ROLES);
  return json(await remoteHealth(ctx));
});
