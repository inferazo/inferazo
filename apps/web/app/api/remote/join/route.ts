import { installTenant } from "@inferazo/auth";
import { HttpError, handle, readJson } from "@/lib/server/http";
import { assertOnprem, joinDevice } from "@/lib/server/remote-access";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/** A device opens its one-time link (no sign-in yet): the code is swapped for the device cookie. */
export const POST = handle(async (req) => {
  assertOnprem();
  const tenantId = await installTenant(db());
  if (!tenantId) throw new HttpError(404, "Not found");
  const { code } = await readJson<{ code?: string }>(req);
  const d = await joinDevice(tenantId, req.headers, code);
  return Response.json(
    { ok: true, name: d.name },
    { headers: { "set-cookie": d.cookie, "cache-control": "no-store" } },
  );
});
