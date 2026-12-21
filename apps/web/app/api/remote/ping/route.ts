import { installTenant, isRemoteRequest, remoteSettings } from "@inferazo/auth";
import { handle, json } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/**
 * Used by the remote access health check: says whether this request came through the remote entry. Through the
 * entry it answers only while remote access is set to "Away from home".
 */
export const GET = handle(async (req) => {
  const remote = isRemoteRequest(req.headers);
  if (remote) {
    const t = await installTenant(db());
    if (!t || (await remoteSettings(db(), t)).mode !== "away")
      return json({ ok: false, error: "Remote access is off" }, 403);
  }
  return json({ ok: true, remote });
});
