import { checkFallbackToken, startFallback } from "@/lib/server/computer-chat";
import { HttpError, handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/**
 * No-connector fallback: the worker starts a computer session for a bot after a person approved its do_on_computer
 * call. Only the worker can call it: `Authorization: Bearer <internalComputerToken(APP_SECRET)>`.
 */
export const POST = handle(async (req) => {
  if (!checkFallbackToken(req.headers.get("authorization"))) throw new HttpError(401, "Not allowed");
  return json(await startFallback(await readJson<Record<string, unknown>>(req)), 201);
});
