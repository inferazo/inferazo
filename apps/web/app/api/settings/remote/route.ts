import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { assertOnprem, remoteView, saveRemoteSettings } from "@/lib/server/remote-access";

export const dynamic = "force-dynamic";

/** Settings → Remote access (on-prem): the mode, how the office connects, the sign-in rules, devices and sessions. */
export const GET = handle(async (req) => {
  assertOnprem();
  const ctx = await requireTenant(req, ADMIN_ROLES);
  return json(await remoteView(ctx));
});

export const PUT = handle(async (req) => {
  assertOnprem();
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const { configProblem } = await saveRemoteSettings(ctx, await readJson<Record<string, unknown>>(req));
  return json({ ...(await remoteView(ctx)), configProblem });
});
