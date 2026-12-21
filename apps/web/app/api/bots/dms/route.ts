import { myDms } from "@/lib/server/bot-dm";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** For the bot list: my conversation with each bot, its last message and whether the bot said something new. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json({ dms: await myDms(ctx) });
});
