import { botWebRead, botWebSearch, botWebState, checkBotWebToken } from "@/lib/server/bot-web";
import { HttpError, handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/**
 * Web search for bots (packages/bots/src/web-tool.ts): the worker's broker asks for the state, a search or a page.
 * Only the worker can call it: `Authorization: Bearer <internalWebToken(APP_SECRET)>`.
 */
export const POST = handle(async (req) => {
  if (!checkBotWebToken(req.headers.get("authorization"))) throw new HttpError(401, "Not allowed");
  const b = await readJson<Record<string, unknown>>(req);
  if (b.action === "state")
    return json(
      await botWebState({
        tenantId: String(b.tenantId ?? ""),
        botId: String(b.botId ?? ""),
        runId: String(b.runId ?? ""),
      }),
    );
  if (b.action === "search") return json(await botWebSearch(b));
  if (b.action === "read") return json(await botWebRead(b));
  throw new HttpError(400, "Unknown action");
});
