import { dmAccess, setDmAccess } from "@/lib/server/bot-dm";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Whether owners and admins may open people's conversations with bots (off by default; only the owner changes it). */
export const GET = handle(async (req) => json(await dmAccess(await requireTenant(req))));

export const PUT = handle(async (req) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ adminsReadBotDms?: unknown }>(req);
  return json(await setDmAccess(ctx, b.adminsReadBotDms));
});
