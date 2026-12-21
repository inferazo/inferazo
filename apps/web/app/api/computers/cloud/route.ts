import { chooseDesktops, cloudDeskSettings, linkCloud, unlinkCloud } from "@/lib/server/cloud-desks/client";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Your own server: Settings → Bot's computer → Desktops (this server, or Inferazo Cloud desktops). */
export const GET = handle(async (req) => json(await cloudDeskSettings(await requireTenant(req))));

/** Link with a pair code made in the Inferazo Cloud workspace: {code, cloudUrl?}. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await linkCloud(ctx, await readJson<{ code?: string; cloudUrl?: string }>(req)));
});

/** {useCloud?: boolean, keepSignIns?: boolean} */
export const PATCH = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await chooseDesktops(ctx, await readJson<{ useCloud?: boolean; keepSignIns?: boolean }>(req)));
});

export const DELETE = handle(async (req) => json(await unlinkCloud(await requireTenant(req))));
