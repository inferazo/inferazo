import { checkSlackRequest, connectionById, handleSlackAction } from "@/lib/server/chat";
import { HttpError, handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** Slack Interactivity Request URL: Approve / Reject buttons. Same signature check as events. */
export const POST = handle(async (req, { params }: P) => {
  const { id } = await params;
  const c = await connectionById(id, "slack");
  if (!c) throw new HttpError(404, "No such connection");
  const body = await req.text();
  if (body.length > 256 * 1024) throw new HttpError(413, "Too big");
  if (!checkSlackRequest(c, req, body)) throw new HttpError(401, "Bad signature");
  let p: unknown;
  try {
    p = JSON.parse(new URLSearchParams(body).get("payload") ?? "");
  } catch {
    throw new HttpError(400, "No payload");
  }
  await handleSlackAction(c, p as Parameters<typeof handleSlackAction>[1]);
  return json({});
});
