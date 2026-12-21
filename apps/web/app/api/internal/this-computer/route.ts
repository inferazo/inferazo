import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { anyOnline, checkInternalToken, createAsk } from "@/lib/server/this-computer";

export const dynamic = "force-dynamic";

/**
 * This computer, for the worker only (`Authorization: Bearer <internalThisComputerToken(APP_SECRET)>`):
 * GET ?tenantId= says whether anyone has the desktop app open with the switch on (the tools are listed then);
 * POST queues a request for the asking person's desktop.
 */
export const GET = handle(async (req) => {
  if (!checkInternalToken(req.headers.get("authorization"))) throw new HttpError(401, "Not allowed");
  return json(anyOnline(new URL(req.url).searchParams.get("tenantId") ?? ""));
});

export const POST = handle(async (req) => {
  if (!checkInternalToken(req.headers.get("authorization"))) throw new HttpError(401, "Not allowed");
  return json(await createAsk(await readJson<Record<string, unknown>>(req)), 201);
});
