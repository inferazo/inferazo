import { checkSlackRequest, connectionById, handleSlackEvent } from "@/lib/server/chat";
import { HttpError, handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/**
 * Slack Events API Request URL for one connection (app_mention and message.im). Signed with the app's signing
 * secret; anything unsigned or older than 5 minutes is refused. Slack retries on errors, so the same event_id is
 * taken once.
 */
export const POST = handle(async (req, { params }: P) => {
  const { id } = await params;
  const c = await connectionById(id, "slack");
  if (!c) throw new HttpError(404, "No such connection");
  const body = await req.text();
  if (body.length > 256 * 1024) throw new HttpError(413, "Too big");
  if (!checkSlackRequest(c, req, body)) throw new HttpError(401, "Bad signature");
  let b: unknown;
  try {
    b = JSON.parse(body);
  } catch {
    throw new HttpError(400, "Not JSON");
  }
  return json(await handleSlackEvent(c, b as Parameters<typeof handleSlackEvent>[1]));
});
