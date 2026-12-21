import { botMailPage, saveBotMail } from "@/lib/server/botmail";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Bots › Bot email: settings, the bots' addresses and the mail log. */
export const GET = handle(async (req) => json(await botMailPage(await requireTenant(req))));

export const PUT = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await saveBotMail(ctx, await readJson<Record<string, unknown>>(req)));
});
