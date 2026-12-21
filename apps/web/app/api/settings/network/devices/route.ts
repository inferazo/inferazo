import { startPairing } from "@/lib/server/connect";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** "Connect this computer": a one-time code (15 minutes) and the command to run on that computer. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await startPairing(ctx, await readJson<{ name?: unknown }>(req).catch(() => ({}))), 201);
});
