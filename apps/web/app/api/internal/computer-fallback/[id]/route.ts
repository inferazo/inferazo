import { checkFallbackToken, fallbackStatus } from "@/lib/server/computer-chat";
import { HttpError, handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** A fallback session's state for the worker that waits on it (same token as the POST). */
export const GET = handle(async (req, { params }: P) => {
  if (!checkFallbackToken(req.headers.get("authorization"))) throw new HttpError(401, "Not allowed");
  const tenantId = new URL(req.url).searchParams.get("tenantId") ?? "";
  if (!tenantId) throw new HttpError(400, "tenantId");
  return json(await fallbackStatus(tenantId, (await params).id));
});
