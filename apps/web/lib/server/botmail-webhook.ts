import { addressesIn, parseAuthResults } from "@inferazo/bots/web";
import { type AddressObject, simpleParser } from "mailparser";
import type { InboundMail } from "./botmail";
import { HttpError } from "./http";

/**
 * The generic inbound webhook for bot mail on your own server (docs/bot-inbox.md): one raw RFC 822 message per POST, as
 *
 *   - the request body (Content-Type message/rfc822, text/plain or application/octet-stream): Cloudflare Email
 *     Routing with a Worker (`fetch(url, { method: "POST", body: message.raw })`), a Postfix pipe through curl, ...;
 *   - a form field `email` (SendGrid Inbound Parse with "POST the raw, full MIME message" ticked);
 *   - a form field `body-mime` (Mailgun Routes: forward() to a URL ending in "mime").
 *
 * The envelope recipient, when the provider tells it (SendGrid `envelope`, Mailgun `recipient`, an `X-Envelope-To`
 * request header), is added to the message's own To / Cc / Delivered-To / X-Original-To. Sender checks: SendGrid's
 * `SPF` / `dkim` fields, else the topmost Authentication-Results header (the one the provider's MX added).
 */
export const MAX_WEBHOOK_BYTES = 30 * 1024 * 1024;

const listOf = (v: AddressObject | AddressObject[] | undefined) =>
  (Array.isArray(v) ? v : v ? [v] : []).flatMap((a) => a.value.map((x) => x.address ?? "")).filter(Boolean);

export async function readWebhookMail(req: Request): Promise<InboundMail> {
  const len = Number(req.headers.get("content-length") ?? 0);
  if (len > MAX_WEBHOOK_BYTES) throw new HttpError(413, "Message too big");
  const ct = (req.headers.get("content-type") ?? "").toLowerCase();
  let raw: Buffer;
  const envelope: string[] = addressesIn(req.headers.get("x-envelope-to"));
  const auth: { spf?: string; dkim?: string; dmarc?: string } = {};
  if (ct.startsWith("multipart/form-data") || ct.startsWith("application/x-www-form-urlencoded")) {
    const form = await req.formData();
    const field = form.get("email") ?? form.get("body-mime");
    if (field === null) throw new HttpError(400, "No raw message: send the field `email` or `body-mime`");
    raw = typeof field === "string" ? Buffer.from(field, "utf8") : Buffer.from(await field.arrayBuffer());
    const env = form.get("envelope");
    if (typeof env === "string") {
      try {
        const e = JSON.parse(env) as { to?: unknown };
        envelope.push(...addressesIn(Array.isArray(e.to) ? e.to.map(String) : String(e.to ?? "")));
      } catch {}
    }
    const rcpt = form.get("recipient");
    if (typeof rcpt === "string") envelope.push(...addressesIn(rcpt));
    const spf = form.get("SPF");
    if (typeof spf === "string") auth.spf = spf.trim().toLowerCase().split(/\s/)[0];
    const dkim = form.get("dkim");
    if (typeof dkim === "string")
      auth.dkim = /:\s*pass\b/i.test(dkim) ? "pass" : /:\s*fail\b/i.test(dkim) ? "fail" : undefined;
  } else {
    raw = Buffer.from(await req.arrayBuffer());
  }
  if (!raw.length) throw new HttpError(400, "Empty message");
  if (raw.length > MAX_WEBHOOK_BYTES) throw new HttpError(413, "Message too big");
  return parseRawMail(raw, envelope, auth);
}

/** A raw message to the shape receiveBotMail() takes. */
export async function parseRawMail(
  raw: Buffer,
  envelope: string[] = [],
  given: { spf?: string; dkim?: string; dmarc?: string } = {},
): Promise<InboundMail> {
  const p = await simpleParser(raw, { skipImageLinks: true });
  const header = (k: string) => {
    const v = p.headers.get(k);
    return typeof v === "string" ? v : v === undefined || v === null ? undefined : JSON.stringify(v);
  };
  const headers: Record<string, string | undefined> = {};
  for (const k of ["auto-submitted", "precedence", "list-id", "list-unsubscribe"]) headers[k] = header(k);
  const ar = p.headerLines
    .filter((l) => l.key === "authentication-results")
    .map((l) => l.line.replace(/^[^:]*:\s*/, ""));
  const fromAr = parseAuthResults(ar);
  const ctv = p.headers.get("content-type") as { value?: string; params?: Record<string, string> } | string | undefined;
  const contentType =
    typeof ctv === "string"
      ? ctv
      : ctv?.value
        ? [ctv.value, ...Object.entries(ctv.params ?? {}).map(([k, v]) => `${k}="${v}"`)].join("; ")
        : null;
  const extraTo = p.headerLines
    .filter((l) => l.key === "delivered-to" || l.key === "x-original-to")
    .flatMap((l) => addressesIn(l.line.replace(/^[^:]*:\s*/, "")));
  const refs = Array.isArray(p.references) ? p.references : p.references ? [p.references] : [];
  return {
    recipients: [...new Set([...envelope, ...listOf(p.to), ...listOf(p.cc), ...extraTo])],
    from: listOf(p.from)[0] ?? "",
    subject: p.subject ?? "",
    text: p.text ?? (typeof p.html === "string" ? p.html.replace(/<[^>]+>/g, " ") : ""),
    html: typeof p.html === "string" ? p.html.slice(0, 200_000) : null,
    messageId: p.messageId ?? null,
    inReplyTo: typeof p.inReplyTo === "string" ? p.inReplyTo : null,
    references: refs.slice(0, 20),
    contentType,
    headers,
    auth: { spf: given.spf ?? fromAr.spf, dkim: given.dkim ?? fromAr.dkim, dmarc: given.dmarc ?? fromAr.dmarc },
    attachments: p.attachments.slice(0, 10).map((a) => ({
      filename: a.filename ?? "attachment",
      contentType: a.contentType,
      content: a.content,
    })),
  };
}
