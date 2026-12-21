import { chatPage, createConnection } from "@/lib/server/chat";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Bots › Chat apps (Teams, Slack, WhatsApp, Telegram): connections, channel mappings and what arrived. */
export const GET = handle(async (req) => json(await chatPage(await requireTenant(req))));

export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json({ connection: await createConnection(ctx, await readJson(req)) }, 201);
});
