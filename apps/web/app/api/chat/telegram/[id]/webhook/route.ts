import { checkTelegramRequest, connectionById, handleTelegram } from "@/lib/server/chat";
import { HttpError, handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/**
 * Telegram Bot API webhook for one connection. Telegram sends the secret_token given to setWebhook in
 * X-Telegram-Bot-Api-Secret-Token; anything without it is refused. The same message is taken once.
 */
export const POST = handle(async (req, { params }: P) => {
  const { id } = await params;
  const c = await connectionById(id, "telegram");
  if (!c) throw new HttpError(404, "No such connection");
  if (!checkTelegramRequest(c, req)) throw new HttpError(401, "Bad secret token");
  const body = await req.text();
  if (body.length > 256 * 1024) throw new HttpError(413, "Too big");
  let b: unknown;
  try {
    b = JSON.parse(body);
  } catch {
    throw new HttpError(400, "Not JSON");
  }
  return json(await handleTelegram(c, b as Parameters<typeof handleTelegram>[1]));
});
