import { checkInternalToken, type InboundMail, receiveBotMail } from "@/lib/server/botmail";
import { HttpError, handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/**
 * Mail the worker received for bots on-prem (its IMAP reader of the bots' mailbox, or its SMTP listener), already
 * parsed. Only the worker can call it: `Authorization: Bearer <internalMailToken(APP_SECRET)>`.
 */
interface Body extends Omit<InboundMail, "attachments"> {
  source: "imap" | "smtp";
  attachments?: { filename: string; contentType: string; base64: string }[];
}

export const POST = handle(async (req) => {
  if (!checkInternalToken(req.headers.get("authorization"))) throw new HttpError(401, "Not allowed");
  const b = await readJson<Body>(req);
  if (b.source !== "imap" && b.source !== "smtp") throw new HttpError(400, "source must be imap or smtp");
  if (!Array.isArray(b.recipients) || typeof b.from !== "string") throw new HttpError(400, "recipients and from");
  const outcomes = await receiveBotMail(
    {
      recipients: b.recipients.map(String),
      from: b.from,
      subject: String(b.subject ?? ""),
      text: String(b.text ?? ""),
      messageId: b.messageId ?? null,
      inReplyTo: b.inReplyTo ?? null,
      references: Array.isArray(b.references) ? b.references.map(String).slice(0, 20) : [],
      html: typeof b.html === "string" ? b.html : null,
      contentType: typeof b.contentType === "string" ? b.contentType : null,
      headers: b.headers ?? {},
      auth: b.auth,
      attachments: (b.attachments ?? []).slice(0, 10).map((a) => ({
        filename: String(a.filename ?? "attachment"),
        contentType: String(a.contentType ?? "application/octet-stream"),
        content: Buffer.from(String(a.base64 ?? ""), "base64"),
      })),
    },
    b.source,
  );
  return json({ outcomes });
});
