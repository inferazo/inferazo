import { networkView, saveNetwork } from "@/lib/server/connect";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Settings → Permissions → Network: my routing switch, my allowed local addresses and my connected computers. */
export const GET = handle(async (req) => json(await networkView(await requireTenant(req))));

export const PATCH = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await saveNetwork(ctx, await readJson<{ route?: unknown; local?: unknown }>(req)));
});
