import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { assertAllowedHost } from "../netguard";
import type { ConnectorInstance, ToolResult } from "../types";
import type { BuiltinDeps, BuiltinFactory } from "./common";
import { asList, checkAddresses, clampLimit, clip, fileResult, json, MAIL_TOOLS, requireString } from "./tools";

/**
 * Generic mailbox over IMAP (read, search, drafts) and SMTP (send), with a mailbox password or app
 * password. The office's own mail server works fully offline. Message ids are "<folder>:<uid>".
 *
 * config: { imapHost, imapPort, imapTls, smtpHost, smtpPort, smtpTls, user, address?, tlsVerify? }
 * secrets: { password }
 */
export interface ImapConfig {
  imapHost: string;
  imapPort: number;
  imapTls: boolean;
  smtpHost?: string;
  smtpPort?: number;
  smtpTls?: boolean;
  user: string;
  address?: string;
  tlsVerify?: boolean;
}

export function imapConfig(c: Record<string, unknown>): ImapConfig {
  const host = (k: string) => {
    const v = c[k];
    if (v === undefined || v === "") return undefined;
    if (typeof v !== "string" || !/^[A-Za-z0-9.-]{1,253}$/.test(v)) throw new Error(`${k} must be a host name`);
    return v;
  };
  const port = (k: string, d: number) => {
    const n = c[k] === undefined || c[k] === "" ? d : Number(c[k]);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${k} must be a port number`);
    return n;
  };
  const imapHost = host("imapHost");
  if (!imapHost) throw new Error("imapHost is required");
  const user = typeof c.user === "string" ? c.user.trim() : "";
  if (!user) throw new Error("user is required");
  const imapTls = c.imapTls !== false;
  const smtpTls = c.smtpTls !== false;
  const smtpHost = host("smtpHost");
  return {
    imapHost,
    imapPort: port("imapPort", imapTls ? 993 : 143),
    imapTls,
    smtpHost,
    smtpPort: smtpHost ? port("smtpPort", smtpTls ? 465 : 587) : undefined,
    smtpTls,
    user,
    address: typeof c.address === "string" && c.address ? c.address : undefined,
    tlsVerify: c.tlsVerify !== false,
  };
}

function parseId(id: string): { folder: string; uid: number } {
  const i = id.lastIndexOf(":");
  const uid = Number(id.slice(i + 1));
  if (i <= 0 || !Number.isInteger(uid) || uid <= 0) throw new Error(`Bad message id ${id}`);
  return { folder: id.slice(0, i), uid };
}

/**
 * Node's TLS and socket errors read like "self-signed certificate; if the root CA is installed locally, try
 * running Node.js with --use-system-ca", which tells an office admin nothing. Say what is wrong with the server.
 */
export function mailServerError(e: unknown, host: string, port: number, what: "IMAP" | "SMTP"): Error {
  const err = e as { code?: string; message?: string; authenticationFailed?: boolean; responseCode?: number };
  const code = err?.code ?? "";
  const msg = err?.message ?? String(e);
  const at = `${what} server ${host}:${port}`;
  if (/SELF_SIGNED|self-signed/i.test(code + msg))
    return new Error(
      `The ${at} uses a self-signed certificate, so the connection is not trusted. Give the server a certificate from a public authority (for example Let's Encrypt), or ask your mail provider for its proper address.`,
    );
  if (code === "CERT_HAS_EXPIRED" || /certificate has expired/i.test(msg))
    return new Error(`The ${at} has an expired certificate. Renew it, then test again.`);
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID" || /altnames|Hostname\/IP does not match/i.test(msg))
    return new Error(
      `The certificate of the ${at} is for a different name. Use the server name the certificate is for.`,
    );
  if (/UNABLE_TO_VERIFY|unable to verify|unable to get local issuer/i.test(code + msg))
    return new Error(`The certificate of the ${at} could not be checked (incomplete or unknown chain).`);
  if (/wrong version number|EPROTO|packet length too long/i.test(code + msg))
    return new Error(
      `The ${at} did not answer with TLS on that port. Check the port, or untick TLS if the server uses STARTTLS.`,
    );
  if (code === "ECONNREFUSED") return new Error(`The ${at} refused the connection. Check the address and port.`);
  if (code === "ENOTFOUND" || code === "EAI_AGAIN")
    return new Error(`${host} was not found. Check the server address.`);
  if (code === "ETIMEDOUT" || code === "ETIMEOUT" || code === "CONNECT_TIMEOUT" || /timed? ?out/i.test(msg))
    return new Error(`The ${at} did not answer in time. Check the address, port and any firewall.`);
  if (
    err?.authenticationFailed ||
    code === "EAUTH" ||
    /AUTHENTICATIONFAILED|Invalid login|authentication failed/i.test(msg)
  )
    return new Error(`The ${at} refused the sign-in. Check the user name and the (app) password.`);
  return e instanceof Error ? e : new Error(msg);
}

const addr = (a: { address?: string; name?: string }[] | undefined) =>
  (a ?? []).map((x) => (x.name ? `${x.name} <${x.address}>` : (x.address ?? ""))).join(", ");

class ImapConnector implements ConnectorInstance {
  private readonly cfg: ImapConfig;
  constructor(private readonly d: BuiltinDeps) {
    this.cfg = imapConfig(d.config);
  }

  async listTools() {
    return this.cfg.smtpHost ? MAIL_TOOLS : MAIL_TOOLS.filter((t) => t.name !== "send_message");
  }

  private password(): string {
    const p = this.d.secrets.password;
    if (typeof p !== "string" || !p) throw new Error("No mailbox password stored: connect the mailbox again");
    return p;
  }

  private async withImap<T>(fn: (c: ImapFlow) => Promise<T>): Promise<T> {
    await assertAllowedHost(this.cfg.imapHost, this.d.mode, this.d.env);
    const client = new ImapFlow({
      host: this.cfg.imapHost,
      port: this.cfg.imapPort,
      secure: this.cfg.imapTls,
      auth: { user: this.cfg.user, pass: this.password() },
      logger: false,
      tls: { rejectUnauthorized: this.cfg.tlsVerify !== false },
      // A server without TLS on 143 must not silently send the password in the clear unless the admin chose it.
      doSTARTTLS: this.cfg.imapTls ? undefined : this.d.config.allowPlain !== true,
      connectionTimeout: 15_000,
      greetingTimeout: 10_000,
      socketTimeout: 60_000,
    });
    try {
      await client.connect();
    } catch (e) {
      throw mailServerError(e, this.cfg.imapHost, this.cfg.imapPort, "IMAP");
    }
    try {
      return await fn(client);
    } finally {
      await client.logout().catch(() => client.close());
    }
  }

  private async summaries(c: ImapFlow, folder: string, uids: number[]) {
    if (uids.length === 0) return [];
    const out: { id: string; from: string; subject: string; date: string | null; unread: boolean }[] = [];
    for await (const m of c.fetch(
      uids,
      { uid: true, envelope: true, flags: true, internalDate: true },
      { uid: true },
    )) {
      out.push({
        id: `${folder}:${m.uid}`,
        from: addr(m.envelope?.from),
        subject: m.envelope?.subject ?? "",
        date: (m.envelope?.date ?? m.internalDate)?.toString()
          ? new Date(m.envelope?.date ?? m.internalDate ?? 0).toISOString()
          : null,
        unread: !m.flags?.has("\\Seen"),
      });
    }
    return out.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
  }

  private async draftsFolder(c: ImapFlow): Promise<string> {
    const list = await c.list();
    const special = list.find((f) => f.specialUse === "\\Drafts");
    if (special) return special.path;
    const named = list.find((f) => /^drafts$/i.test(f.name));
    if (named) return named.path;
    await c.mailboxCreate("Drafts");
    return "Drafts";
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    switch (name) {
      case "list_folders":
        return this.withImap(async (c) =>
          json((await c.list()).map((f) => ({ id: f.path, name: f.name, special: f.specialUse ?? null }))),
        );
      case "list_messages": {
        const folder = typeof args.folder === "string" && args.folder ? args.folder : "INBOX";
        const limit = clampLimit(args.limit, 20);
        return this.withImap(async (c) => {
          const lock = await c.getMailboxLock(folder, { readOnly: true });
          try {
            const found = await c.search(args.unreadOnly ? { seen: false } : { all: true }, { uid: true });
            const uids = (found || []).sort((a, b) => a - b).slice(-limit);
            return json(await this.summaries(c, folder, uids));
          } finally {
            lock.release();
          }
        });
      }
      case "search_messages": {
        const q = requireString(args, "query");
        const limit = clampLimit(args.limit, 20);
        return this.withImap(async (c) => {
          const lock = await c.getMailboxLock("INBOX", { readOnly: true });
          try {
            const found = await c.search({ or: [{ subject: q }, { from: q }, { body: q }] }, { uid: true });
            const uids = (found || []).sort((a, b) => a - b).slice(-limit);
            return json(await this.summaries(c, "INBOX", uids));
          } finally {
            lock.release();
          }
        });
      }
      case "read_message": {
        const { folder, uid } = parseId(requireString(args, "id"));
        return this.withImap(async (c) => {
          const lock = await c.getMailboxLock(folder, { readOnly: true });
          try {
            const m = await c.fetchOne(String(uid), { source: true }, { uid: true });
            if (m === false || !m.source) throw new Error("Message not found");
            const p = await simpleParser(m.source);
            const list = (v: typeof p.to) => (Array.isArray(v) ? v.map((x) => x.text).join(", ") : (v?.text ?? ""));
            return json({
              id: `${folder}:${uid}`,
              from: p.from?.text ?? "",
              to: list(p.to),
              cc: list(p.cc),
              subject: p.subject ?? "",
              date: p.date?.toISOString() ?? null,
              messageId: p.messageId ?? null,
              body: clip(p.text ?? (typeof p.html === "string" ? p.html.replace(/<[^>]+>/g, " ") : "")),
              attachments: p.attachments.map((a) => a.filename ?? "(unnamed)"),
            });
          } finally {
            lock.release();
          }
        });
      }
      case "get_attachment": {
        const { folder, uid } = parseId(requireString(args, "id"));
        const want = requireString(args, "name");
        return this.withImap(async (c) => {
          const lock = await c.getMailboxLock(folder, { readOnly: true });
          try {
            const m = await c.fetchOne(String(uid), { source: true }, { uid: true });
            if (m === false || !m.source) throw new Error("Message not found");
            const p = await simpleParser(m.source);
            const a = p.attachments.find((x) => (x.filename ?? "(unnamed)") === want);
            if (!a) throw new Error(`No attachment named ${want}`);
            return fileResult(want, a.contentType, a.content);
          } finally {
            lock.release();
          }
        });
      }
      case "draft_reply": {
        const { folder, uid } = parseId(requireString(args, "id"));
        const body = requireString(args, "body");
        return this.withImap(async (c) => {
          let original: Awaited<ReturnType<typeof simpleParser>>;
          {
            const lock = await c.getMailboxLock(folder, { readOnly: true });
            try {
              const m = await c.fetchOne(String(uid), { source: true }, { uid: true });
              if (m === false || !m.source) throw new Error("Message not found");
              original = await simpleParser(m.source);
            } finally {
              lock.release();
            }
          }
          const me = (this.cfg.address ?? this.cfg.user).toLowerCase();
          const replyTo = original.replyTo?.text || original.from?.text || "";
          const others =
            args.replyAll === true
              ? [original.to, original.cc]
                  .flatMap((v) => (Array.isArray(v) ? v : v ? [v] : []))
                  .flatMap((v) => v.value.map((x) => x.address ?? ""))
                  .filter((a) => a && a.toLowerCase() !== me)
              : [];
          const subject = /^re:/i.test(original.subject ?? "")
            ? (original.subject ?? "")
            : `Re: ${original.subject ?? ""}`;
          const raw = await new MailComposer({
            from: this.cfg.address ?? this.cfg.user,
            to: replyTo,
            cc: others.length ? others : undefined,
            subject,
            text: body,
            inReplyTo: original.messageId,
            references: [
              ...(Array.isArray(original.references)
                ? original.references
                : original.references
                  ? [original.references]
                  : []),
              ...(original.messageId ? [original.messageId] : []),
            ],
          })
            .compile()
            .build();
          const drafts = await this.draftsFolder(c);
          const res = await c.append(drafts, raw, ["\\Draft", "\\Seen"]);
          return json({
            draftId: res !== false && res.uid ? `${drafts}:${res.uid}` : `${drafts}:?`,
            to: replyTo,
            subject,
          });
        });
      }
      case "send_message": {
        if (!this.cfg.smtpHost) throw new Error("This mailbox has no SMTP server set, so it cannot send");
        const to = checkAddresses(asList(args.to));
        const cc = checkAddresses(asList(args.cc));
        if (to.length === 0) throw new Error("to is required");
        const subject = requireString(args, "subject");
        const body = requireString(args, "body");
        await assertAllowedHost(this.cfg.smtpHost, this.d.mode, this.d.env);
        const transport = nodemailer.createTransport({
          host: this.cfg.smtpHost,
          port: this.cfg.smtpPort,
          secure: this.cfg.smtpTls,
          auth: { user: this.cfg.user, pass: this.password() },
          tls: { rejectUnauthorized: this.cfg.tlsVerify !== false },
          requireTLS: !this.cfg.smtpTls && this.d.config.allowPlain !== true,
          // "Unencrypted on the office network" means exactly that: no opportunistic STARTTLS either.
          ignoreTLS: !this.cfg.smtpTls && this.d.config.allowPlain === true,
          connectionTimeout: 15_000,
        });
        let inReplyTo: string | undefined;
        if (typeof args.inReplyToId === "string" && args.inReplyToId) {
          const { folder, uid } = parseId(args.inReplyToId);
          inReplyTo = await this.withImap(async (c) => {
            const lock = await c.getMailboxLock(folder, { readOnly: true });
            try {
              const m = await c.fetchOne(String(uid), { envelope: true }, { uid: true });
              return m ? (m.envelope?.messageId ?? undefined) : undefined;
            } finally {
              lock.release();
            }
          });
        }
        const info = await transport
          .sendMail({
            from: this.cfg.address ?? this.cfg.user,
            to,
            cc: cc.length ? cc : undefined,
            subject,
            text: body,
            inReplyTo,
            references: inReplyTo,
          })
          .catch((e: unknown) => {
            throw mailServerError(e, this.cfg.smtpHost ?? "", this.cfg.smtpPort ?? 0, "SMTP");
          });
        transport.close();
        return json({ sent: true, to, messageId: info.messageId });
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }
}

export const imapConnector: BuiltinFactory = (d) => new ImapConnector(d);

/** A quick check used by the wizard's Test step: log in and count the inbox. */
export async function testImap(d: BuiltinDeps): Promise<{ inbox: number }> {
  const c = new ImapConnector(d);
  const r = await c.callTool("list_messages", { limit: 1 });
  return { inbox: JSON.parse(r.content[0]?.text ?? "[]").length };
}
