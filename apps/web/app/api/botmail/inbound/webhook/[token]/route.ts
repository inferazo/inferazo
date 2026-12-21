import { webhookTokenOk } from "@inferazo/bots/web";
import { loadConfig } from "@inferazo/core";
import { receiveBotMail } from "@/lib/server/botmail";
import { readWebhookMail } from "@/lib/server/botmail-webhook";
import { HttpError, handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ token: string }> };

/**
 * Bot mail from a mail provider's inbound webhook, on your own server (Bots › Bot email › "An inbound webhook"): the
 * raw message (see lib/server/botmail-webhook.ts for the formats). The path token is the workspace's, shown once; mail
 * counts only for bot addresses of the workspace whose token it is. Always 200 for a well-formed call (providers
 * retry anything else); the outcome per recipient is in the body.
 */
export const POST = handle(async (req, { params }: P) => {
  if (loadConfig().mode === "saas") throw new HttpError(404, "Not found");
  const { token } = await params;
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) throw new HttpError(401, "Not allowed");
  const mail = await readWebhookMail(req);
  const outcomes = await receiveBotMail(mail, "webhook", (s) => s.inbound === "webhook" && webhookTokenOk(s, token));
  return json({ outcomes });
});
