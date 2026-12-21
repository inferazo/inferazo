import {
  checkInternalChatToken,
  connectionById,
  handleSlackAction,
  handleSlackEvent,
  handleTelegram,
} from "@/lib/server/chat";
import { HttpError, handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/**
 * Slack payloads the worker received over Socket Mode and Telegram updates it long-polled (on-prem behind a
 * firewall), passed on as they came. Only the worker can call it: `Authorization: Bearer <internalChatToken(APP_SECRET)>`.
 */
export const POST = handle(async (req) => {
  if (!checkInternalChatToken(req.headers.get("authorization"))) throw new HttpError(401, "Not allowed");
  const b = await readJson<{ connectionId?: string; type?: string; payload?: unknown }>(req);
  if (b.type === "telegram") {
    const t = await connectionById(String(b.connectionId ?? ""), "telegram");
    if (!t) throw new HttpError(404, "No such connection");
    return json(await handleTelegram(t, b.payload as Parameters<typeof handleTelegram>[1]));
  }
  const c = await connectionById(String(b.connectionId ?? ""), "slack");
  if (!c) throw new HttpError(404, "No such connection");
  if (b.type === "events_api")
    return json(await handleSlackEvent(c, b.payload as Parameters<typeof handleSlackEvent>[1]));
  if (b.type === "interactive")
    return json(await handleSlackAction(c, b.payload as Parameters<typeof handleSlackAction>[1]));
  return json({ ok: true });
});
