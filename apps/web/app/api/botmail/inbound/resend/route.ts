import { addressesIn, TRIAL_BOT_DOMAIN, verifySvix } from "@inferazo/bots/web";
import { loadConfig } from "@inferazo/core";
import { type InboundMail, receiveBotMail } from "@/lib/server/botmail";
import { HttpError, handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/**
 * Resend Receiving → bots (Inferazo Cloud). Resend posts `email.received` here (Svix-signed with
 * RESEND_INBOUND_WEBHOOK_SECRET); the event holds metadata only, so the message and its attachments are fetched from
 * Resend's receiving API with the trial's Resend key (RESEND_API_KEY, else the password of SMTP_URL when that is
 * Resend's SMTP). Events for other domains on the same Resend account (e.g. the hub inbox) are ignored: only
 * recipients @BOTMAIL_DOMAIN (bots.inferazo.com) count.
 */
interface ResendEvent {
  type?: string;
  data?: {
    email_id?: string;
    from?: string;
    to?: string[];
    cc?: string[];
    received_for?: string[];
    subject?: string;
    message_id?: string;
  };
}

function resendKey(env = process.env): string | null {
  if (env.RESEND_API_KEY) return env.RESEND_API_KEY;
  try {
    const u = new URL(env.SMTP_URL ?? "");
    if (/resend/i.test(u.hostname) && u.password) return decodeURIComponent(u.password);
  } catch {}
  return null;
}

const MAX_ATTACHMENT = 25 * 1024 * 1024;

async function api<T>(path: string, key: string): Promise<T> {
  const base = (process.env.RESEND_API_URL ?? "https://api.resend.com").replace(/\/+$/, "");
  const r = await fetch(`${base}${path}`, {
    headers: { authorization: `Bearer ${key}`, accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`Resend ${path.split("/").slice(0, 3).join("/")}: ${r.status}`);
  return (await r.json()) as T;
}

function headerMap(h: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (Array.isArray(h)) {
    for (const x of h)
      if (x && typeof x === "object" && "name" in x)
        out[String(x.name).toLowerCase()] = String((x as { value?: unknown }).value ?? "");
  } else if (h && typeof h === "object") {
    for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v ?? "");
  }
  return out;
}

function authResult(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && "result" in v) return String((v as { result: unknown }).result);
  if (v && typeof v === "object" && "status" in v) return String((v as { status: unknown }).status);
  return undefined;
}

export const POST = handle(async (req) => {
  if (loadConfig().mode !== "saas") throw new HttpError(404, "Not found");
  const secret = process.env.RESEND_INBOUND_WEBHOOK_SECRET;
  if (!secret) throw new HttpError(503, "Bot email is not set up on this server");
  const body = await req.text();
  if (body.length > 256 * 1024) throw new HttpError(413, "Too big");
  const ok = verifySvix(
    secret,
    {
      id: req.headers.get("svix-id"),
      timestamp: req.headers.get("svix-timestamp"),
      signature: req.headers.get("svix-signature"),
    },
    body,
  );
  if (!ok) throw new HttpError(401, "Bad signature");
  const ev = JSON.parse(body) as ResendEvent;
  const domain = (process.env.BOTMAIL_DOMAIN || TRIAL_BOT_DOMAIN).toLowerCase();
  // A bot's own email bounced or was reported as spam: counted against its sending (may pause it).
  if (ev.type === "email.bounced" || ev.type === "email.complained") {
    const bot = addressesIn(ev.data?.from ?? "").filter((a) => a.endsWith(`@${domain}`));
    if (!bot.length) return json({ ignored: "not a bot's email" });
    const outcomes = await receiveBotMail(
      {
        recipients: bot,
        from: "",
        subject: ev.data?.subject ?? "",
        text: "",
        messageId: ev.data?.email_id ? `<${ev.type}.${ev.data.email_id}@resend>` : null,
        report: ev.type === "email.bounced" ? "bounce" : "complaint",
      },
      "resend",
    );
    return json({ outcomes });
  }
  if (ev.type !== "email.received" || !ev.data?.email_id) return json({ ignored: "not a received email" });
  const recipients = addressesIn([
    ...(ev.data.to ?? []),
    ...(ev.data.cc ?? []),
    ...(ev.data.received_for ?? []),
  ]).filter((a) => a.endsWith(`@${domain}`));
  if (!recipients.length) return json({ ignored: "not for bots" });

  const key = resendKey();
  if (!key) throw new HttpError(503, "No Resend key to fetch the message with");
  const id = encodeURIComponent(ev.data.email_id);
  const full = await api<{
    from?: string;
    subject?: string;
    text?: string | null;
    html?: string | null;
    headers?: unknown;
    message_id?: string;
    authentication?: Record<string, unknown>;
  }>(`/emails/receiving/${id}`, key);
  const headers = headerMap(full.headers);
  const list = await api<{
    data?: { filename?: string; size?: number; content_type?: string; download_url?: string }[];
  }>(`/emails/receiving/${id}/attachments`, key).catch(() => ({ data: [] }));
  const attachments: NonNullable<InboundMail["attachments"]> = [];
  for (const a of (list.data ?? []).slice(0, 10)) {
    if (!a.download_url || (a.size ?? 0) > MAX_ATTACHMENT) continue;
    const r = await fetch(a.download_url, { signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (!r?.ok) continue;
    const content = Buffer.from(await r.arrayBuffer());
    if (content.byteLength > MAX_ATTACHMENT) continue;
    attachments.push({ filename: a.filename ?? "attachment", contentType: a.content_type ?? "", content });
  }
  const text =
    full.text ??
    (typeof full.html === "string"
      ? full.html
          .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
      : "");
  const auth = full.authentication ?? {};
  const outcomes = await receiveBotMail(
    {
      recipients,
      from: full.from ?? ev.data.from ?? "",
      subject: full.subject ?? ev.data.subject ?? "",
      text,
      messageId: full.message_id ?? ev.data.message_id ?? null,
      inReplyTo: headers["in-reply-to"] ?? null,
      references: (headers.references ?? "").split(/\s+/).filter(Boolean).slice(0, 20),
      html: typeof full.html === "string" ? full.html.slice(0, 200_000) : null,
      headers,
      attachments,
      auth: { spf: authResult(auth.spf), dkim: authResult(auth.dkim), dmarc: authResult(auth.dmarc) },
    },
    "resend",
  );
  return json({ outcomes });
});
