import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { assertOnprem, inviteDevice } from "@/lib/server/remote-access";

export const dynamic = "force-dynamic";

/** Add a device: answers the one-time link and its QR code (shown once). */
export const POST = handle(async (req) => {
  assertOnprem();
  const ctx = await requireTenant(req, ADMIN_ROLES);
  return json(await inviteDevice(ctx, await readJson<{ name?: string; email?: string }>(req)), 201);
});
