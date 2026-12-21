/**
 * Bot email in the worker (on-prem receiving, and sending every bot's replies):
 *
 *   - botMailSender: replies go out through BOTMAIL_SMTP_URL, else SMTP_URL (the office relay on-prem; Resend's SMTP
 *     on Inferazo Cloud), From the bot's own address, marked Auto-Submitted so other robots do not answer them.
 *   - pollBotMailboxes: option (a), a dedicated mailbox read over IMAP (the workspace's mailbox connector); new mail is
 *     handed to the web app. The first look only notes what is there.
 *   - startBotMailSmtp: option (b), our own SMTP listener (BOTMAIL_SMTP_PORT) for a domain whose MX points here. It
 *     accepts only recipients that are bot addresses, caps the size, offers STARTTLS when given a certificate, and
 *     checks SPF / DKIM / DMARC with mailauth: mail failing DMARC, or failing SPF without a passing DKIM signature, is
 *     refused with 550.
 *
 * Receiving itself (checks, the mail log, attachments, the bot's run) happens in the web app:
 * POST /api/botmail/inbound/raw with the internal token.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { type BotMailSender, internalMailToken, type OutgoingBotMail, type TriggerSources } from "@inferazo/bots";
import { type AppConfig, log, SYSTEM_TENANT, tenantLogger } from "@inferazo/core";
import { type Db, featureSettings, withTenant } from "@inferazo/db";
import { and, eq, sql } from "drizzle-orm";
import { authenticate } from "mailauth";
import { type AddressObject, simpleParser } from "mailparser";
import nodemailer from "nodemailer";
import { SMTPServer, type SMTPServerOptions } from "smtp-server";

export function botMailSender(cfg: AppConfig, env = process.env, f: typeof fetch = fetch): BotMailSender | undefined {
  const url = env.BOTMAIL_SMTP_URL || cfg.mail.smtpUrl;
  const headers = (m: OutgoingBotMail) => ({ "Auto-Submitted": "auto-replied", "X-Inferazo-Bot": m.botId });
  if (cfg.mail.transport === "outbox") {
    const dir = env.MAIL_OUTBOX_DIR ?? "./.data/outbox";
    return {
      async send(m) {
        await mkdir(dir, { recursive: true });
        await writeFile(
          path.join(dir, `${Date.now()}-${crypto.randomUUID()}.json`),
          JSON.stringify({ kind: "botmail", ...m, at: new Date().toISOString() }),
        );
      },
    };
  }
  // A provider's HTTP API instead of SMTP (BOTMAIL_SEND_API=resend, BOTMAIL_SEND_API_KEY). The provider sets the
  // Message-ID itself, so answers thread by In-Reply-To where it is kept, else by subject and correspondent.
  if (env.BOTMAIL_SEND_API === "resend" && env.BOTMAIL_SEND_API_KEY) {
    const base = (env.BOTMAIL_SEND_API_URL || "https://api.resend.com").replace(/\/+$/, "");
    return {
      async send(m) {
        const r = await f(`${base}/emails`, {
          method: "POST",
          headers: { authorization: `Bearer ${env.BOTMAIL_SEND_API_KEY}`, "content-type": "application/json" },
          body: JSON.stringify({
            from: m.from,
            to: m.to.split(/,\s*/),
            ...(m.cc?.length ? { cc: m.cc } : {}),
            subject: m.subject,
            text: m.text,
            headers: {
              ...headers(m),
              ...(m.inReplyTo ? { "In-Reply-To": m.inReplyTo } : {}),
              ...(m.references?.length ? { References: m.references.join(" ") } : {}),
            },
          }),
          signal: AbortSignal.timeout(30_000),
        });
        if (!r.ok) throw new Error(`The mail provider answered ${r.status}`);
      },
    };
  }
  if (!url) return undefined;
  const t = nodemailer.createTransport(url);
  return {
    async send(m: OutgoingBotMail) {
      await t.sendMail({
        from: m.from,
        to: m.to,
        cc: m.cc?.length ? m.cc : undefined,
        subject: m.subject,
        text: m.text,
        messageId: m.messageId,
        inReplyTo: m.inReplyTo ?? undefined,
        references: m.references?.length ? m.references : (m.inReplyTo ?? undefined),
        headers: headers(m),
      });
    },
  };
}

export interface InboundPayload {
  source: "imap" | "smtp";
  recipients: string[];
  from: string;
  subject: string;
  text: string;
  messageId?: string | null;
  inReplyTo?: string | null;
  references?: string[];
  html?: string | null;
  /** The message's own Content-Type (a delivery report or spam complaint is multipart/report). */
  contentType?: string | null;
  headers?: Record<string, string>;
  auth?: { spf?: string; dkim?: string; dmarc?: string };
  attachments?: { filename: string; contentType: string; base64: string }[];
}

/** Hands received mail to the web app (WEB_INTERNAL_URL, else APP_URL). */
export function inboundPoster(cfg: AppConfig, env = process.env, f: typeof fetch = fetch) {
  const base = (env.WEB_INTERNAL_URL || cfg.appUrl).replace(/\/+$/, "");
  const token = internalMailToken(cfg.appSecret);
  return async (p: InboundPayload): Promise<unknown> => {
    const r = await f(`${base}/api/botmail/inbound/raw`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(p),
      signal: AbortSignal.timeout(120_000),
    });
    if (!r.ok) throw new Error(`web app answered ${r.status}`);
    return r.json();
  };
}

/** The Content-Type header as mailparser gives it ({value, params}) back to one line. */
export function contentTypeOf(v: unknown): string | null {
  if (!v) return null;
  if (typeof v === "string") return v;
  const o = v as { value?: string; params?: Record<string, string> };
  if (!o.value) return null;
  return [o.value, ...Object.entries(o.params ?? {}).map(([k, x]) => `${k}="${x}"`)].join("; ");
}

const listText = (v: AddressObject | AddressObject[] | undefined) =>
  (Array.isArray(v) ? v : v ? [v] : []).flatMap((a) => a.value.map((x) => x.address ?? "")).filter(Boolean);

// ---------------------------------------------------------------------------------------------------------------
// (a) IMAP mailbox

const SEEN_KEEP = 500;

/** Read each IMAP bots' mailbox once; new messages go to the web app. Called from the worker's sweep. */
export async function pollBotMailboxes(db: Db, src: TriggerSources, post: (p: InboundPayload) => Promise<unknown>) {
  const rows = (
    await db.execute<{ tenant_id: string; connector_id: string }>(sql`select * from botmail_imap_tenants()`)
  ).rows;
  for (const r of rows) {
    const tlog = tenantLogger(r.tenant_id);
    try {
      const [f] = await withTenant(db, r.tenant_id, (tx) =>
        tx
          .select()
          .from(featureSettings)
          .where(and(eq(featureSettings.tenantId, r.tenant_id), eq(featureSettings.feature, "botmail"))),
      );
      const state = (f?.config.imapSeen ?? null) as { connectorId?: string; ids?: string[] } | null;
      const list = JSON.parse(await src.connectorTool(r.tenant_id, r.connector_id, "list_messages", { limit: 30 })) as {
        id: string;
      }[];
      const first = !state || state.connectorId !== r.connector_id;
      const seen = new Set(first ? [] : (state?.ids ?? []));
      const fresh = first
        ? []
        : list
            .filter((m) => !seen.has(m.id))
            .reverse()
            .slice(0, 10);
      for (const m of fresh) {
        const msg = JSON.parse(await src.connectorTool(r.tenant_id, r.connector_id, "read_message", { id: m.id })) as {
          from: string;
          to: string;
          cc: string;
          subject: string;
          body: string;
          messageId: string | null;
          attachments: string[];
        };
        const attachments: NonNullable<InboundPayload["attachments"]> = [];
        for (const name of (msg.attachments ?? []).slice(0, 10)) {
          try {
            const a = JSON.parse(
              await src.connectorTool(r.tenant_id, r.connector_id, "get_attachment", { id: m.id, name }),
            ) as { mimeType?: string; data?: string };
            if (a.data) attachments.push({ filename: name, contentType: a.mimeType ?? "", base64: a.data });
          } catch {
            // An attachment too big or unreadable: the mail still goes through with its name.
          }
        }
        await post({
          source: "imap",
          recipients: [msg.to, msg.cc].filter(Boolean),
          from: msg.from,
          subject: msg.subject,
          text: msg.body,
          messageId: msg.messageId,
          attachments,
        });
      }
      const ids = [...new Set([...list.map((m) => m.id), ...seen])].slice(0, SEEN_KEEP);
      await withTenant(db, r.tenant_id, (tx) =>
        tx
          .update(featureSettings)
          .set({
            config: sql`${featureSettings.config} || ${JSON.stringify({ imapSeen: { connectorId: r.connector_id, ids } })}::jsonb`,
          })
          .where(and(eq(featureSettings.tenantId, r.tenant_id), eq(featureSettings.feature, "botmail"))),
      );
    } catch (e) {
      tlog.warn("bots' mailbox could not be read", { error: (e as Error).message });
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// (b) our own SMTP listener

export interface SmtpListenerOptions {
  db: Db;
  post: (p: InboundPayload) => Promise<unknown>;
  port: number;
  host?: string;
  maxBytes?: number;
  /** PEM key and certificate for STARTTLS (BOTMAIL_SMTP_TLS_KEY / _CERT files). */
  tls?: { key: Buffer; cert: Buffer };
  /** This server's name in the greeting and for SPF (BOTMAIL_SMTP_HOSTNAME). */
  hostname?: string;
  /** Test hook: DNS for SPF/DKIM/DMARC. */
  resolver?: (name: string, rr: string) => Promise<unknown>;
}

const smtpError = (code: number, message: string) => Object.assign(new Error(message), { responseCode: code });

/** Accept, refuse or check one message's sender authentication. */
export function authVerdict(a: { spf?: string; dkim?: string; dmarc?: string }): string | null {
  if (a.dmarc === "fail") return "DMARC check failed";
  if (a.spf === "fail" && a.dkim !== "pass") return "SPF check failed and no valid DKIM signature";
  return null;
}

export async function startBotMailSmtp(o: SmtpListenerOptions): Promise<SMTPServer> {
  const maxBytes = o.maxBytes ?? 25 * 1024 * 1024;
  const opts: SMTPServerOptions = {
    name: o.hostname,
    banner: "Inferazo bot mail",
    authOptional: true,
    disabledCommands: o.tls ? ["AUTH"] : ["AUTH", "STARTTLS"],
    ...(o.tls ? { key: o.tls.key, cert: o.tls.cert } : {}),
    size: maxBytes,
    maxClients: 50,
    logger: false,
    socketTimeout: 60_000,
    async onRcptTo(address, session, cb) {
      try {
        if (session.envelope.rcptTo.length >= 20) return cb(smtpError(452, "Too many recipients"));
        const r = await o.db.execute(sql`select id from bot_address_lookup(${address.address})`);
        if (!r.rows.length) return cb(smtpError(550, "No such mailbox here"));
        cb();
      } catch {
        cb(smtpError(451, "Try again later"));
      }
    },
    onData(stream, session, cb) {
      const parts: Buffer[] = [];
      stream.on("data", (c: Buffer) => parts.push(c));
      stream.on("end", async () => {
        try {
          if ((stream as unknown as { sizeExceeded?: boolean }).sizeExceeded)
            return cb(smtpError(552, "Message too big"));
          const raw = Buffer.concat(parts);
          const mailFrom = session.envelope.mailFrom ? session.envelope.mailFrom.address : "";
          const res = await authenticate(raw, {
            ip: session.remoteAddress,
            helo: session.hostNameAppearsAs,
            mta: o.hostname ?? "inferazo.local",
            sender: mailFrom,
            ...(o.resolver ? { resolver: o.resolver } : {}),
          } as Parameters<typeof authenticate>[1]);
          const result = (x: unknown) =>
            x && typeof x === "object" ? (x as { status?: { result?: string } }).status?.result : undefined;
          const dkims = (res.dkim?.results ?? []) as unknown[];
          const auth = {
            spf: result(res.spf),
            dkim: dkims.some((d) => result(d) === "pass") ? "pass" : result(dkims[0]),
            dmarc: result(res.dmarc),
          };
          const verdict = authVerdict(auth);
          if (verdict) {
            log.info("bot mail refused", { tenant_id: SYSTEM_TENANT, reason: verdict });
            return cb(smtpError(550, verdict));
          }
          const p = await simpleParser(raw);
          const headers: Record<string, string> = {};
          for (const k of ["auto-submitted", "precedence", "list-id", "list-unsubscribe"]) {
            const v = p.headers.get(k);
            if (v) headers[k] = typeof v === "string" ? v : JSON.stringify(v);
          }
          await o.post({
            source: "smtp",
            recipients: session.envelope.rcptTo.map((r) => r.address),
            from: listText(p.from)[0] ?? mailFrom,
            subject: p.subject ?? "",
            text: p.text ?? (typeof p.html === "string" ? p.html.replace(/<[^>]+>/g, " ") : ""),
            messageId: p.messageId ?? null,
            inReplyTo: typeof p.inReplyTo === "string" ? p.inReplyTo : null,
            references: (Array.isArray(p.references) ? p.references : p.references ? [p.references] : []).slice(0, 20),
            html: typeof p.html === "string" ? p.html.slice(0, 200_000) : null,
            contentType: contentTypeOf(p.headers.get("content-type")),
            headers,
            auth,
            attachments: p.attachments.slice(0, 10).map((a) => ({
              filename: a.filename ?? "attachment",
              contentType: a.contentType,
              base64: a.content.toString("base64"),
            })),
          });
          cb();
        } catch (e) {
          log.error("bot mail not delivered", { tenant_id: SYSTEM_TENANT, error: (e as Error).message });
          cb(smtpError(451, "Try again later"));
        }
      });
    },
  };
  const server = new SMTPServer(opts);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port, o.host ?? "0.0.0.0", () => resolve());
  });
  server.on("error", (e) => log.error("bot mail SMTP error", { tenant_id: SYSTEM_TENANT, error: e.message }));
  return server;
}
