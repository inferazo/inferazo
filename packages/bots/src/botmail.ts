/**
 * Bot email addresses: each bot can have its own address (docs/bot-inbox.md). Mail to it starts a run of that bot,
 * which reads it as untrusted data and can answer, file it, put a task on the board or ask its person
 * (bot-inbox.ts: the tools and every rule an outgoing email must pass).
 *
 *   Inferazo Cloud  <bot>.<workspace>@bots.inferazo.com, received by Resend (email.received webhook, Svix-signed),
 *                 sent through the trial's mail service. OFF unless the operator sets BOTMAIL_IN_SAAS=1 and
 *                 RESEND_INBOUND_WEBHOOK_SECRET (no mail domain is wired for the trial yet).
 *   On-prem       (a) a mailbox on the office mail server read over IMAP (a mailbox connector): plus-addresses of it
 *                 (bots+<bot>@office.example), or a catch-all mailbox for a whole domain (<bot>@bots.office.example).
 *                 (b) our own SMTP listener (worker, port BOTMAIL_SMTP_PORT) with the domain's MX pointing at the
 *                 server: <bot>@<domain>; SPF/DKIM/DMARC checked, failing mail refused.
 *                 (c) an inbound webhook (POST /api/botmail/inbound/webhook/<token>): the raw message, from Cloudflare
 *                 Email Routing, SendGrid Inbound Parse (raw), Mailgun (forward to a URL ending in "mime"), or a
 *                 Postfix pipe: <bot>@<domain>.
 *                 Replies go out through the office SMTP relay or a provider's API (BOTMAIL_SEND_API).
 *
 * Settings live in feature_settings (feature "botmail"): see BotMailSettings. Receiving itself runs in the web app
 * (apps/web/lib/server/botmail.ts); this file holds the rules both sides share and the worker's sending.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  botApprovals,
  botMail,
  botRuns,
  botSteps,
  bots,
  type Db,
  featureSettings,
  logActivity,
  type Tx,
  withTenant,
} from "@inferazo/db";
import { and, eq, gte, isNull, sql } from "drizzle-orm";

export type InboundMethod = "off" | "resend" | "imap" | "smtp" | "webhook";

export interface BotMailSettings {
  enabled: boolean;
  inbound: InboundMethod;
  /** smtp / webhook / imap catch-all: the domain bots get addresses at, e.g. bots.office.example. */
  domain?: string;
  /** imap: the mailbox connector the bots' mail arrives in, and its address (bots@office.example). */
  connectorId?: string;
  mailbox?: string;
  /** imap: plus-addresses of the mailbox (default), or a catch-all mailbox that gets all mail for `domain`. */
  imapAddresses: "plus" | "catchall";
  /** Senders whose replies go out without asking: exact addresses or @domain. */
  autoSendTo: string[];
  /** Keep allowed attachments of incoming mail in the bot's Library (workspace documents, uploaded as the bot). */
  attachmentsToDocuments: boolean;
  /** Bulk mail: more recipients per email, no daily limit on first contacts. Off unless an admin turns it on. */
  allowBulk: boolean;
  /** A small model call checks each incoming email for instructions aimed at AI assistants (besides fixed patterns). */
  injectionModelCheck: boolean;
  /** webhook: SHA-256 of the path token (the token itself is shown once). */
  webhookTokenHash?: string;
}

export const TRIAL_BOT_DOMAIN = "bots.inferazo.com";

/**
 * Why bot email cannot run on this server, or null. Inferazo Cloud has no mail domain wired yet: it stays off
 * unless the operator sets BOTMAIL_IN_SAAS=1 and the Resend webhook secret (docs/bot-inbox.md, "Inferazo Cloud").
 */
export function botMailUnavailable(
  mode: "saas" | "onprem",
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (mode !== "saas") return null;
  if (env.BOTMAIL_IN_SAAS !== "1" || !env.RESEND_INBOUND_WEBHOOK_SECRET)
    return "Bot email addresses are not switched on at app.inferazo.com yet. On your own server they work with your own domain.";
  return null;
}

export function botMailSettings(
  raw: Record<string, unknown> | undefined | null,
  mode: "saas" | "onprem",
  env: Record<string, string | undefined> = process.env,
): BotMailSettings {
  const c = raw ?? {};
  const inbound = (["off", "resend", "imap", "smtp", "webhook"] as const).find((x) => x === c.inbound) ?? "off";
  return {
    enabled: c.enabled === true && !botMailUnavailable(mode, env),
    // Inferazo Cloud receives only through Resend; on-prem never does.
    inbound: mode === "saas" ? "resend" : inbound === "resend" ? "off" : inbound,
    domain: typeof c.domain === "string" ? c.domain : undefined,
    connectorId: typeof c.connectorId === "string" ? c.connectorId : undefined,
    mailbox: typeof c.mailbox === "string" ? c.mailbox : undefined,
    imapAddresses: c.imapAddresses === "catchall" ? "catchall" : "plus",
    autoSendTo: Array.isArray(c.autoSendTo) ? c.autoSendTo.filter((x): x is string => typeof x === "string") : [],
    // Kept by default (scanned first, see bot-inbox.ts scanAttachment); an admin can switch it off.
    attachmentsToDocuments: c.attachmentsToDocuments !== false,
    allowBulk: c.allowBulk === true,
    injectionModelCheck: c.injectionModelCheck !== false,
    webhookTokenHash: typeof c.webhookTokenHash === "string" ? c.webhookTokenHash : undefined,
  };
}

export const hashMailToken = (t: string) => createHash("sha256").update(t).digest("hex");

/** A webhook path token matches the workspace's stored hash (constant time). */
export function webhookTokenOk(s: BotMailSettings, token: string | null | undefined): boolean {
  if (!s.webhookTokenHash || !token) return false;
  const a = Buffer.from(hashMailToken(token));
  const b = Buffer.from(s.webhookTokenHash);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function loadBotMailSettings(tx: Tx, tenantId: string, mode: "saas" | "onprem") {
  const [r] = await tx
    .select({ config: featureSettings.config })
    .from(featureSettings)
    .where(and(eq(featureSettings.tenantId, tenantId), eq(featureSettings.feature, "botmail")));
  return botMailSettings(r?.config, mode);
}

/** "Deadline Watch" -> "deadline-watch". */
export function mailSlug(name: string): string {
  const s = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 30)
    .replace(/-+$/, "");
  return s || "bot";
}

const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const ADDRESS = /^[a-z0-9._%+-]{1,64}@([a-z0-9-]+\.)+[a-z]{2,63}$/;
export const isDomain = (d: string) => DOMAIN.test(d.toLowerCase());
export const isAddress = (a: string) => ADDRESS.test(a.toLowerCase());

/** "Tessa" / "tessa.k" -> a valid local part an admin may choose, or null. */
export function cleanLocalPart(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase();
  return /^[a-z0-9](?:[a-z0-9._-]{0,38}[a-z0-9])?$/.test(s) && !/\.\./.test(s) ? s : null;
}

/**
 * A bot's address under the workspace's settings, or null when receiving is not set up. `suffix` makes it unique
 * when two bots share a slug ("-2"). `localPart` is the admin's own choice for this bot ("tessa"): on a domain of
 * the workspace's own it is the whole part before @.
 */
export function botAddressFor(
  s: BotMailSettings,
  mode: "saas" | "onprem",
  botName: string,
  workspaceSlug: string,
  suffix = "",
  env: Record<string, string | undefined> = process.env,
  localPart?: string | null,
): string | null {
  const bot = `${localPart || mailSlug(botName)}${suffix}`;
  if (mode === "saas") {
    const domain = (env.BOTMAIL_DOMAIN || TRIAL_BOT_DOMAIN).toLowerCase();
    return `${bot}.${mailSlug(workspaceSlug)}@${domain}`;
  }
  if ((s.inbound === "smtp" || s.inbound === "webhook") && s.domain && isDomain(s.domain))
    return `${bot}@${s.domain.toLowerCase()}`;
  if (s.inbound === "imap" && s.imapAddresses === "catchall" && s.domain && isDomain(s.domain))
    return `${bot}@${s.domain.toLowerCase()}`;
  if (s.inbound === "imap" && s.mailbox && isAddress(s.mailbox)) {
    const [local, domain] = s.mailbox.toLowerCase().split("@");
    return `${local}+${bot}@${domain}`;
  }
  return null;
}

/** Addresses in a header value: "Ann <ann@x.com>, b@y.org" -> ["ann@x.com", "b@y.org"]. */
export function addressesIn(v: string | string[] | null | undefined): string[] {
  const text = Array.isArray(v) ? v.join(", ") : (v ?? "");
  return [
    ...new Set((text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,63}/g) ?? []).map((a) => a.toLowerCase())),
  ];
}

/** On the admin's auto-send list: the exact address, or its "@domain". */
export function autoSendAllowed(to: string, list: string[]): boolean {
  const a = to.toLowerCase();
  const domain = a.slice(a.indexOf("@"));
  return list.some((x) => {
    const y = x.trim().toLowerCase();
    return y === a || (y.startsWith("@") && y === domain);
  });
}

/** Mail no bot should answer: auto-replies, bulk and list mail, bounces (RFC 3834). */
export function isAutomatedMail(headers: Record<string, string | undefined>, from: string): string | null {
  const h = (k: string) => (headers[k] ?? headers[k.toLowerCase()] ?? "").toLowerCase();
  if (h("auto-submitted") && h("auto-submitted") !== "no") return "an automatic reply";
  if (/^(bulk|junk|list|auto_reply)$/.test(h("precedence"))) return "bulk or list mail";
  if (h("list-id") || h("list-unsubscribe")) return "mailing-list mail";
  if (/^(mailer-daemon|postmaster|no-?reply)@/i.test(from)) return "a bounce or no-reply sender";
  return null;
}

/**
 * Svix webhook signature (what Resend uses): base64 HMAC-SHA256 of "<svix-id>.<svix-timestamp>.<raw body>" with the
 * base64 secret after "whsec_"; the header holds one or more "v1,<sig>" separated by spaces. Timestamps more than
 * five minutes off are refused (replays).
 */
export function verifySvix(
  secret: string,
  h: { id: string | null; timestamp: string | null; signature: string | null },
  body: string,
  now = Date.now(),
): boolean {
  if (!h.id || !h.timestamp || !h.signature) return false;
  const ts = Number(h.timestamp);
  if (!Number.isFinite(ts) || Math.abs(now / 1000 - ts) > 300) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const want = createHmac("sha256", key).update(`${h.id}.${h.timestamp}.${body}`).digest();
  return h.signature.split(" ").some((part) => {
    const [v, sig] = part.split(",");
    if (v !== "v1" || !sig) return false;
    const got = Buffer.from(sig, "base64");
    return got.length === want.length && timingSafeEqual(got, want);
  });
}

export function signSvix(secret: string, id: string, timestamp: number, body: string): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  return `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
}

/**
 * The token the worker's IMAP reader and SMTP listener use for POST /api/botmail/inbound/raw: an HMAC of a fixed label
 * with APP_SECRET, so both sides know it and nothing new is configured.
 */
export function internalMailToken(appSecret: string): string {
  return createHmac("sha256", appSecret).update("inferazo:botmail-inbound:v1").digest("hex");
}

/** Incoming mail to one bot per hour; more is refused (and recorded). */
export const inboundPerHour = (mode: "saas" | "onprem") => (mode === "saas" ? 20 : 200);

export const replySubject = (s: string) => (/^re:/i.test(s.trim()) ? s.trim() : `Re: ${s.trim() || "(no subject)"}`);

// ---------------------------------------------------------------------------------------------------------------
// Sending (worker)

export interface OutgoingBotMail {
  from: string;
  /** One address, or several comma-separated. */
  to: string;
  cc?: string[];
  subject: string;
  text: string;
  inReplyTo?: string | null;
  references?: string[];
  /** Our own Message-ID, so answers to it find their thread. */
  messageId?: string;
  botId: string;
}

export interface BotMailSender {
  send(m: OutgoingBotMail): Promise<void>;
}

export const EMAIL_REPLY_TOOL = "email.reply";

async function sendsLast24h(tx: Tx, tenantId: string, botId: string) {
  const [r] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(botSteps)
    .where(
      and(
        eq(botSteps.tenantId, tenantId),
        eq(botSteps.botId, botId),
        eq(botSteps.effect, "send"),
        eq(botSteps.status, "ok"),
        gte(botSteps.createdAt, new Date(Date.now() - 86_400_000)),
      ),
    );
  return r?.n ?? 0;
}

/** Recipients that are themselves bot addresses (any tenant) are never written to: two bots would loop. */
async function isBotAddress(db: Db, addr: string) {
  const r = await db.execute<{ id: string }>(sql`select id from bot_address_lookup(${addr})`);
  return r.rows.length > 0;
}

/**
 * After a run started by incoming mail finishes: the mail counts as handled even when the bot neither answered nor
 * filed it (its final answer is a note for its person, never emailed; answering is inbox.reply, see bot-inbox.ts).
 */
export async function afterBotMailRun(db: Db, tenantId: string, runId: string): Promise<void> {
  await withTenant(db, tenantId, async (tx) => {
    const [run] = await tx
      .select({ status: botRuns.status })
      .from(botRuns)
      .where(and(eq(botRuns.tenantId, tenantId), eq(botRuns.id, runId)));
    if (run?.status !== "done") return;
    await tx
      .update(botMail)
      .set({ status: "handled" })
      .where(
        and(
          eq(botMail.tenantId, tenantId),
          eq(botMail.runId, runId),
          eq(botMail.direction, "in"),
          eq(botMail.status, "received"),
        ),
      );
  });
}

/** Older email replies (tool email.reply, before the inbox tools) still waiting in Approvals are sent like this. */
async function sendNow(
  db: Db,
  tenantId: string,
  runId: string,
  replyToMailId: string,
  out: OutgoingBotMail,
  sender: BotMailSender | undefined,
  how: "auto" | "approved",
  existingOutId?: string,
) {
  let status = "sent";
  let reason: string | null = null;
  if (await isBotAddress(db, out.to)) {
    status = "blocked";
    reason = "The recipient is another bot's address";
  } else if (!sender) {
    status = "failed";
    reason = "Sending mail is not set up on this server";
  } else {
    try {
      await sender.send(out);
    } catch (e) {
      status = "failed";
      reason = (e as Error).message.slice(0, 300);
    }
  }
  await withTenant(db, tenantId, async (tx) => {
    if (existingOutId)
      await tx
        .update(botMail)
        .set({ status, reason })
        .where(and(eq(botMail.tenantId, tenantId), eq(botMail.id, existingOutId)));
    else
      await tx.insert(botMail).values({
        id: crypto.randomUUID(),
        tenantId,
        botId: out.botId,
        direction: "out",
        status,
        reason,
        fromAddr: out.from,
        toAddr: out.to,
        subject: out.subject,
        body: out.text.slice(0, 20_000),
        inReplyTo: out.inReplyTo ?? null,
        source: "bot",
        runId,
        replyToMailId,
      });
    if (status === "sent")
      await tx.insert(botSteps).values({
        id: crypto.randomUUID(),
        tenantId,
        runId,
        botId: out.botId,
        kind: "tool",
        tool: EMAIL_REPLY_TOOL,
        effect: "send",
        args: { to: out.to, subject: out.subject },
        status: "ok",
        detail: how === "auto" ? "sent without asking (sender on the auto-send list)" : "sent after approval",
      });
    await logActivity(tx, {
      tenantId,
      actorEmail: `bot:${out.botId}`,
      action: status === "sent" ? "bot.mail.send" : "bot.mail.not_sent",
      targetType: "bot_run",
      targetId: runId,
      detail: { to: out.to, subject: out.subject, how, reason },
    });
  });
}

/**
 * Email replies a person decided on (the resume job of a finished run): approved ones are sent (if the daily send
 * cap still allows), rejected ones are marked. Returns true when it handled any.
 */
export async function settleEmailReplies(
  db: Db,
  tenantId: string,
  runId: string,
  sender: BotMailSender | undefined,
): Promise<boolean> {
  const decided = await withTenant(db, tenantId, (tx) =>
    tx
      .select({ a: botApprovals, bot: bots })
      .from(botApprovals)
      .innerJoin(bots, and(eq(bots.tenantId, botApprovals.tenantId), eq(bots.id, botApprovals.botId)))
      .where(
        and(
          eq(botApprovals.tenantId, tenantId),
          eq(botApprovals.runId, runId),
          eq(botApprovals.tool, EMAIL_REPLY_TOOL),
          isNull(botApprovals.result),
        ),
      ),
  );
  let any = false;
  for (const { a, bot } of decided) {
    if (a.status === "pending") continue;
    any = true;
    const [outRow] = await withTenant(db, tenantId, (tx) =>
      tx
        .select()
        .from(botMail)
        .where(and(eq(botMail.tenantId, tenantId), eq(botMail.approvalId, a.id))),
    );
    const args = a.args as unknown as OutgoingBotMail & { replyToMailId: string };
    let result = "not sent";
    if (a.status === "approved") {
      const capOk = (await withTenant(db, tenantId, (tx) => sendsLast24h(tx, tenantId, bot.id))) < bot.sendCapPerDay;
      if (capOk) {
        await sendNow(
          db,
          tenantId,
          runId,
          args.replyToMailId,
          { ...args, botId: bot.id },
          sender,
          "approved",
          outRow?.id,
        );
        result = "sent";
      } else {
        result = "not sent: daily send limit reached";
        if (outRow)
          await withTenant(db, tenantId, (tx) =>
            tx
              .update(botMail)
              .set({ status: "failed", reason: "The bot's daily send limit was reached" })
              .where(and(eq(botMail.tenantId, tenantId), eq(botMail.id, outRow.id))),
          );
      }
    } else if (outRow) {
      await withTenant(db, tenantId, (tx) =>
        tx
          .update(botMail)
          .set({
            status: "rejected",
            reason: a.status === "expired" ? "Nobody approved it in 24 hours" : "A person said no",
          })
          .where(and(eq(botMail.tenantId, tenantId), eq(botMail.id, outRow.id))),
      );
    }
    await withTenant(db, tenantId, (tx) =>
      tx
        .update(botApprovals)
        .set({ result })
        .where(and(eq(botApprovals.tenantId, tenantId), eq(botApprovals.id, a.id))),
    );
  }
  return any;
}
