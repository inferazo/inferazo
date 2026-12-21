import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { createBot, listBots } from "@/lib/server/gateway";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  return json({ bots: await listBots(ctx) });
});

/** Creates a bot identity for the gateway. Its token is shown once, here, and stored only as a hash. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const b = await readJson<{ name?: string }>(req);
  return json(await createBot(ctx, String(b.name ?? "")), 201);
});
