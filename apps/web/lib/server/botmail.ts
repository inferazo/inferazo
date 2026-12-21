import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  addressesIn,
  type BotMailSettings,
  botAddressFor,
  botMailMatches,
  botMailSettings,
  botMailUnavailable,
  classifyInjection,
  cleanLocalPart,
  createRun,
  ensureConversation,
  fireRoutine,
  hashMailToken,
  hiddenHtmlText,
  inboundPerHour,
  inboxRunInstructions,
  injectionSignals,
  internalMailToken,
  isAddress,
  isAutomatedMail,
  isDomain,
  loadBotMailSettings,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENTS_TOTAL,
  maybePause,
  postRoomMessage,
  reportKind,
  scanAttachment,
  scopesWithInbox,
  scopesWithoutInbox,
  threadOf,
  triggerInput,
} from "@inferazo/bots/web";
import { loadConfig, tenantLogger } from "@inferazo/core";
import {
  botAddresses,
  botApprovals,
  botMail,
  bots,
  connectors,
  logActivity,
  organization,
  routines,
  type Tx,
  withSpaceScope,
  withTenant,
} from "@inferazo/db";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { assertId, assertMayUse, isAdmin } from "./bots";
import type { TenantContext } from "./context";
import { ingestUpload, MAX_UPLOAD_BYTES } from "./documents";
import { entitlements } from "./entitlements";
import { setFeature } from "./features";
import { HttpError } from "./http";
import { callModelFull } from "./invoices";
import { db } from "./services";

/**
 * Bot email addresses (Bots › Bot email) and each bot's Inbox (docs/bot-inbox.md): settings, addresses, the mail log,
 * and receiving. Every way mail arrives (Resend's webhook on Inferazo Cloud; on-prem the worker's IMAP reader or
 * SMTP listener, or the inbound webhook) ends in receiveBotMail() with the same normalised message. The sending rules
 * and the bot's inbox tools are in packages/bots/src/bot-inbox.ts.
 */
const mode = () => loadConfig().mode;

/**
 * Why bot email is off for this workspace, or null: the server cannot (botMailUnavailable: the hosted service needs
 * BOTMAIL_IN_SAAS and the Resend secret), or the workspace's Inferazo Cloud plan does not include it / is read-only.
 */
async function planMailOff(tenantId: string): Promise<string | null> {
  const off = botMailUnavailable(mode());
  if (off) return off;
  const e = await entitlements(tenantId);
  if (e.botEmail) return null;
  return e.access.level !== "full"
    ? (e.access.reason ?? "Your workspace is read-only")
    : "Bot email addresses are not part of your plan. Upgrade at Settings → Plan & billing.";
}

export interface InboundMail {
  /** Every recipient we were told of (To, Cc, the envelope / received-for). */
  recipients: string[];
  from: string;
  subject: string;
  text: string;
  html?: string | null;
  messageId?: string | null;
  inReplyTo?: string | null;
  references?: string[];
  /** The message's Content-Type: multipart/report marks a bounce or spam complaint. */
  contentType?: string | null;
  headers?: Record<string, string | undefined>;
  attachments?: { filename: string; contentType: string; content: Buffer }[];
  /** SPF / DKIM / DMARC results when the receiver checked them. */
  auth?: { spf?: string; dkim?: string; dmarc?: string };
  /** The provider already told us this is a bounce or a spam complaint (Resend's events). */
  report?: "bounce" | "complaint";
}

export type InboundSource = "resend" | "imap" | "smtp" | "webhook";

async function workspaceSlug(tenantId: string): Promise<string> {
  const [o] = await db().select({ slug: organization.slug }).from(organization).where(eq(organization.id, tenantId));
  return o?.slug ?? tenantId.slice(0, 12);
}

/**
 * A free address for this bot (a "-2" suffix when another bot, anywhere, has it). An admin's own local part is used
 * as it is: taken means 409, never a suffix the admin did not choose.
 */
async function freeAddress(
  tx: Tx,
  tenantId: string,
  botName: string,
  settings: BotMailSettings,
  localPart?: string | null,
) {
  const ws = await workspaceSlug(tenantId);
  for (let i = 1; i < 20; i++) {
    const a = botAddressFor(settings, mode(), botName, ws, i === 1 ? "" : `-${i}`, process.env, localPart);
    if (!a) return null;
    const taken = await tx.execute<{ id: string }>(sql`select id from bot_address_lookup(${a})`);
    const mine = await tx.select().from(botAddresses).where(eq(botAddresses.address, a));
    if (!taken.rows.length && !mine.length) return a;
    if (localPart) throw new HttpError(409, `${a} is taken; pick another name`);
  }
  throw new HttpError(409, "No free address for this bot name; rename the bot");
}

const publicSettings = (s: BotMailSettings) => {
  const { webhookTokenHash, ...rest } = s;
  return { ...rest, hasWebhookToken: !!webhookTokenHash };
};

export async function botMailPage(ctx: TenantContext, extra: { webhookToken?: string } = {}) {
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const settings = await loadBotMailSettings(tx, ctx.tenantId, mode());
    const addresses = await tx
      .select({
        id: botAddresses.id,
        botId: botAddresses.botId,
        address: botAddresses.address,
        botName: bots.name,
        enabled: botAddresses.enabled,
        localPart: botAddresses.localPart,
        dailyCap: botAddresses.dailyCap,
        perRecipientCap: botAddresses.perRecipientCap,
        newRecipients: botAddresses.newRecipients,
        pausedAt: botAddresses.pausedAt,
        pausedReason: botAddresses.pausedReason,
      })
      .from(botAddresses)
      .innerJoin(bots, and(eq(bots.tenantId, botAddresses.tenantId), eq(bots.id, botAddresses.botId)))
      .where(eq(botAddresses.tenantId, ctx.tenantId));
    const mail = await tx
      .select({
        id: botMail.id,
        botId: botMail.botId,
        direction: botMail.direction,
        status: botMail.status,
        reason: botMail.reason,
        fromAddr: botMail.fromAddr,
        toAddr: botMail.toAddr,
        subject: botMail.subject,
        body: botMail.body,
        attachments: botMail.attachments,
        flags: botMail.flags,
        runId: botMail.runId,
        createdAt: botMail.createdAt,
      })
      .from(botMail)
      .where(eq(botMail.tenantId, ctx.tenantId))
      .orderBy(desc(botMail.createdAt))
      .limit(100);
    const mailboxes = await tx
      .select({ id: connectors.id, name: connectors.name, config: connectors.config })
      .from(connectors)
      .where(and(eq(connectors.tenantId, ctx.tenantId), eq(connectors.kind, "imap")));
    return {
      mode: mode(),
      unavailable: await planMailOff(ctx.tenantId),
      settings: publicSettings(settings),
      addresses,
      mail: isAdmin(ctx) ? mail : mail.map((m) => ({ ...m, body: "" })),
      mailboxes: mailboxes.map((m) => ({
        id: m.id,
        name: m.name,
        address: (m.config.address as string | undefined) ?? (m.config.user as string | undefined) ?? "",
      })),
      smtpPort: Number(process.env.BOTMAIL_SMTP_PUBLIC_PORT ?? 25),
      webhookPath: "/api/botmail/inbound/webhook/",
      /** Shown once, right after it was made. */
      webhookToken: extra.webhookToken ?? null,
      canEdit: isAdmin(ctx),
    };
  });
}

export async function saveBotMail(ctx: TenantContext, raw: Record<string, unknown>) {
  if (!isAdmin(ctx)) throw new HttpError(403, "Only admins change bot email");
  const m = mode();
  const off = await planMailOff(ctx.tenantId);
  if (off && raw.enabled === true) throw new HttpError(400, off, "botmail_unavailable");
  const { webhookTokenHash: _ignored, newWebhookToken, ...input } = raw;
  const s = botMailSettings({ ...input }, m);
  if (m === "onprem" && s.enabled) {
    if ((s.inbound === "smtp" || s.inbound === "webhook") && !(s.domain && isDomain(s.domain)))
      throw new HttpError(400, "Give the domain whose mail comes to this server, e.g. bots.yourfirm.com");
    if (s.inbound === "imap") {
      if (!s.mailbox || !isAddress(s.mailbox)) throw new HttpError(400, "Give the bots' mailbox address");
      if (!s.connectorId) throw new HttpError(400, "Pick the mailbox connector the bots' mail arrives in");
      if (s.imapAddresses === "catchall" && !(s.domain && isDomain(s.domain)))
        throw new HttpError(400, "Give the domain the catch-all mailbox receives, e.g. bots.yourfirm.com");
    }
    if (s.inbound === "off") throw new HttpError(400, "Pick how mail reaches the bots");
  }
  const allow = s.autoSendTo.map((x) => x.trim().toLowerCase()).filter(Boolean);
  const bad = allow.filter((x) => !(isAddress(x) || (x.startsWith("@") && isDomain(x.slice(1)))));
  if (bad.length) throw new HttpError(400, `Not an address or @domain: ${bad.join(", ")}`);
  let webhookToken: string | undefined;
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const before = await loadBotMailSettings(tx, ctx.tenantId, m);
    // The webhook's path token: made the first time the webhook is picked (or on request), shown once, stored hashed.
    let tokenHash = before.webhookTokenHash;
    if (s.inbound === "webhook" && (!tokenHash || newWebhookToken === true)) {
      webhookToken = randomBytes(24).toString("base64url");
      tokenHash = hashMailToken(webhookToken);
    }
    const config: Record<string, unknown> = {
      ...s,
      autoSendTo: allow.slice(0, 100),
      domain: s.domain?.toLowerCase() ?? null,
      mailbox: s.mailbox?.toLowerCase() ?? null,
      connectorId: s.connectorId ?? null,
      webhookTokenHash: tokenHash ?? null,
    };
    if (config.inbound === "imap") {
      const [c] = await tx
        .select()
        .from(connectors)
        .where(and(eq(connectors.tenantId, ctx.tenantId), eq(connectors.id, String(config.connectorId ?? ""))));
      if (c?.kind !== "imap") throw new HttpError(400, "Pick an IMAP mailbox connector");
    }
    await setFeature(tx, ctx.tenantId, "botmail", config, ctx.userId);
    const now = await loadBotMailSettings(tx, ctx.tenantId, m);
    // A different domain or mailbox: every bot's address follows (an admin's own local part is kept).
    const rows = await tx
      .select({
        id: botAddresses.id,
        name: bots.name,
        localPart: botAddresses.localPart,
        address: botAddresses.address,
      })
      .from(botAddresses)
      .innerJoin(bots, and(eq(bots.tenantId, botAddresses.tenantId), eq(bots.id, botAddresses.botId)))
      .where(eq(botAddresses.tenantId, ctx.tenantId));
    for (const r of rows) {
      await tx
        .update(botAddresses)
        .set({ address: `pending-${r.id}` })
        .where(eq(botAddresses.id, r.id));
    }
    for (const r of rows) {
      const a = await freeAddress(tx, ctx.tenantId, r.name, now, r.localPart).catch(() =>
        freeAddress(tx, ctx.tenantId, r.name, now),
      );
      if (a) await tx.update(botAddresses).set({ address: a }).where(eq(botAddresses.id, r.id));
      else await tx.delete(botAddresses).where(eq(botAddresses.id, r.id));
    }
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "bot.mail.settings",
      targetType: "tenant",
      targetId: ctx.tenantId,
      detail: {
        enabled: now.enabled,
        inbound: now.inbound,
        autoSendTo: now.autoSendTo.length,
        allowBulk: now.allowBulk,
        newWebhookToken: !!webhookToken,
      },
    });
  });
  return botMailPage(ctx, { webhookToken });
}

async function setInboxScopes(tx: Tx, tenantId: string, botId: string, on: boolean) {
  const [b] = await tx
    .select({ scopes: bots.scopes })
    .from(bots)
    .where(and(eq(bots.tenantId, tenantId), eq(bots.id, botId)));
  if (!b) return;
  await tx
    .update(bots)
    .set({ scopes: on ? scopesWithInbox(b.scopes) : scopesWithoutInbox(b.scopes) })
    .where(and(eq(bots.tenantId, tenantId), eq(bots.id, botId)));
}

export async function giveAddress(ctx: TenantContext, botId: string, raw: Record<string, unknown> = {}) {
  if (!isAdmin(ctx)) throw new HttpError(403, "Only admins give bots an address");
  assertId(botId);
  const localPart = raw.localPart === undefined || raw.localPart === "" ? null : cleanLocalPart(raw.localPart);
  if (raw.localPart && !localPart)
    throw new HttpError(400, "The name before @ may use letters, digits, dots, - and _ (up to 40)");
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const settings = await loadBotMailSettings(tx, ctx.tenantId, mode());
    if (!settings.enabled) throw new HttpError(400, (await planMailOff(ctx.tenantId)) ?? "Turn bot email on first");
    const [bot] = await tx
      .select()
      .from(bots)
      .where(and(eq(bots.tenantId, ctx.tenantId), eq(bots.id, botId)));
    if (!bot) throw new HttpError(404, "Not found");
    const [have] = await tx
      .select()
      .from(botAddresses)
      .where(and(eq(botAddresses.tenantId, ctx.tenantId), eq(botAddresses.botId, botId)));
    if (have) return have;
    const address = await freeAddress(tx, ctx.tenantId, bot.name, settings, localPart);
    if (!address) throw new HttpError(400, "Finish the bot email settings first");
    const [row] = await tx
      .insert(botAddresses)
      .values({ id: crypto.randomUUID(), tenantId: ctx.tenantId, botId, address, localPart, createdBy: ctx.userId })
      .returning();
    await setInboxScopes(tx, ctx.tenantId, botId, true);
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "bot.mail.address",
      targetType: "bot",
      targetId: botId,
      detail: { bot: bot.name, address },
    });
    return row!;
  });
}

/**
 * An admin changes one bot's address and its sending rules: the name before @, its daily and per-recipient caps,
 * whether a person approves mail to new recipients, on/off, and resuming sending after a pause.
 */
export async function updateAddress(ctx: TenantContext, botId: string, raw: Record<string, unknown>) {
  if (!isAdmin(ctx)) throw new HttpError(403, "Only admins change bot addresses");
  assertId(botId);
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const [a] = await tx
      .select()
      .from(botAddresses)
      .where(and(eq(botAddresses.tenantId, ctx.tenantId), eq(botAddresses.botId, botId)));
    if (!a) throw new HttpError(404, "This bot has no address");
    const set: Partial<typeof botAddresses.$inferInsert> = {};
    const int = (v: unknown, lo: number, hi: number, what: string) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < lo || n > hi)
        throw new HttpError(400, `${what}: a whole number from ${lo} to ${hi}`);
      return n;
    };
    if (raw.dailyCap !== undefined) set.dailyCap = int(raw.dailyCap, 1, 500, "Emails a day");
    if (raw.perRecipientCap !== undefined)
      set.perRecipientCap = int(raw.perRecipientCap, 1, 50, "Emails a day to one person");
    if (raw.newRecipients !== undefined) {
      if (raw.newRecipients !== "ask" && raw.newRecipients !== "mode")
        throw new HttpError(400, "newRecipients is ask or mode");
      set.newRecipients = raw.newRecipients;
    }
    if (typeof raw.enabled === "boolean") set.enabled = raw.enabled;
    if (raw.resume === true) {
      set.pausedAt = null;
      set.pausedReason = null;
    }
    if (raw.localPart !== undefined) {
      const lp = raw.localPart === "" || raw.localPart === null ? null : cleanLocalPart(raw.localPart);
      if (raw.localPart && !lp)
        throw new HttpError(400, "The name before @ may use letters, digits, dots, - and _ (up to 40)");
      const settings = await loadBotMailSettings(tx, ctx.tenantId, mode());
      const [bot] = await tx
        .select({ name: bots.name })
        .from(bots)
        .where(and(eq(bots.tenantId, ctx.tenantId), eq(bots.id, botId)));
      await tx
        .update(botAddresses)
        .set({ address: `pending-${a.id}` })
        .where(eq(botAddresses.id, a.id));
      const next = await freeAddress(tx, ctx.tenantId, bot!.name, settings, lp);
      if (!next) throw new HttpError(400, "Finish the bot email settings first");
      set.address = next;
      set.localPart = lp;
    }
    const [row] = await tx.update(botAddresses).set(set).where(eq(botAddresses.id, a.id)).returning();
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: raw.resume === true ? "bot.mail.resume" : "bot.mail.address_change",
      targetType: "bot",
      targetId: botId,
      detail: { from: a.address, ...set, pausedAt: undefined },
    });
    return row!;
  });
}

export async function removeAddress(ctx: TenantContext, botId: string) {
  if (!isAdmin(ctx)) throw new HttpError(403, "Only admins remove addresses");
  assertId(botId);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const [r] = await tx
      .delete(botAddresses)
      .where(and(eq(botAddresses.tenantId, ctx.tenantId), eq(botAddresses.botId, botId)))
      .returning();
    if (!r) throw new HttpError(404, "Not found");
    await setInboxScopes(tx, ctx.tenantId, botId, false);
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "bot.mail.address_remove",
      targetType: "bot",
      targetId: botId,
      detail: { address: r.address },
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------
// A bot's Inbox tab (bot details panel)

/** May this person read the mail itself? Admins and the bot's person (who made it); others see who and when. */
const readsBodies = (ctx: TenantContext, bot: { createdBy: string }) => isAdmin(ctx) || bot.createdBy === ctx.userId;

async function inboxBot(tx: Tx, ctx: TenantContext, botId: string) {
  assertId(botId);
  const [b] = await tx
    .select()
    .from(bots)
    .where(and(eq(bots.tenantId, ctx.tenantId), eq(bots.id, botId)));
  if (!b) throw new HttpError(404, "Not found");
  await assertMayUse(tx, ctx, b);
  return b;
}

export interface InboxThread {
  id: string;
  subject: string;
  /** The other side: who wrote, or whom the bot wrote to. */
  with: string;
  last: string;
  count: number;
  /** waiting: the bot has not answered or filed it | answered | filed | needs_ok: a reply waits for approval */
  state: "waiting" | "answered" | "filed" | "needs_ok" | "refused";
  folder: string | null;
  flagged: boolean;
  preview: string;
}

export async function botInbox(ctx: TenantContext, botId: string) {
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const bot = await inboxBot(tx, ctx, botId);
    const [addr] = await tx
      .select()
      .from(botAddresses)
      .where(and(eq(botAddresses.tenantId, ctx.tenantId), eq(botAddresses.botId, bot.id)));
    const settings = await loadBotMailSettings(tx, ctx.tenantId, mode());
    const rows = await tx
      .select()
      .from(botMail)
      .where(and(eq(botMail.tenantId, ctx.tenantId), eq(botMail.botId, bot.id)))
      .orderBy(desc(botMail.createdAt))
      .limit(400);
    const pending = await tx
      .select({ args: botApprovals.args })
      .from(botApprovals)
      .where(
        and(
          eq(botApprovals.tenantId, ctx.tenantId),
          eq(botApprovals.botId, bot.id),
          eq(botApprovals.tool, "inbox.reply"),
          eq(botApprovals.status, "pending"),
        ),
      );
    const waitingOk = new Set(pending.map((p) => String((p.args as { mailId?: unknown }).mailId ?? "")));
    const bodies = readsBodies(ctx, bot);
    const threads = new Map<string, InboxThread>();
    const newestIn = new Set<string>();
    for (const m of rows) {
      const key = m.threadId ?? m.id;
      let t = threads.get(key);
      if (!t) {
        t = {
          id: key,
          subject: m.subject || "(no subject)",
          with: m.direction === "in" ? m.fromAddr : m.toAddr,
          last: m.createdAt.toISOString(),
          count: 0,
          state:
            m.status === "refused" || m.status === "bounce" || m.status === "complaint"
              ? "refused"
              : m.direction === "out" || m.status === "answered"
                ? "answered"
                : "waiting",
          folder: null,
          flagged: false,
          preview: bodies ? m.body.replace(/\s+/g, " ").slice(0, 140) : "",
        };
        threads.set(key, t);
      }
      t.count++;
      t.flagged ||= m.flags.length > 0;
      // Rows come newest first: the newest incoming message decides where the conversation is filed.
      if (m.direction === "in" && !newestIn.has(key)) {
        newestIn.add(key);
        t.with = m.fromAddr;
        if (m.folder && t.state !== "refused") {
          t.folder = m.folder;
          t.state = "filed";
        }
        if (m.status === "handled" && t.state === "waiting") t.state = "answered";
      }
      if (m.direction === "in" && waitingOk.has(m.id)) t.state = "needs_ok";
    }
    return {
      address: addr
        ? {
            address: addr.address,
            enabled: addr.enabled,
            dailyCap: addr.dailyCap,
            perRecipientCap: addr.perRecipientCap,
            newRecipients: addr.newRecipients,
            paused: addr.pausedAt ? (addr.pausedReason ?? "Paused") : null,
          }
        : null,
      emailOn: settings.enabled,
      unavailable: await planMailOff(ctx.tenantId),
      canManage: isAdmin(ctx),
      readsBodies: bodies,
      threads: [...threads.values()].slice(0, 100),
    };
  });
}

export async function botInboxThread(ctx: TenantContext, botId: string, threadId: string) {
  assertId(threadId);
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const bot = await inboxBot(tx, ctx, botId);
    const rows = await tx
      .select()
      .from(botMail)
      .where(and(eq(botMail.tenantId, ctx.tenantId), eq(botMail.botId, bot.id), eq(botMail.threadId, threadId)))
      .orderBy(botMail.createdAt);
    if (!rows.length) throw new HttpError(404, "Not found");
    const ids = rows.filter((r) => r.direction === "in").map((r) => r.id);
    const pending = ids.length
      ? (
          await tx
            .select({
              id: botApprovals.id,
              args: botApprovals.args,
              summary: botApprovals.summary,
              createdAt: botApprovals.createdAt,
            })
            .from(botApprovals)
            .where(
              and(
                eq(botApprovals.tenantId, ctx.tenantId),
                eq(botApprovals.botId, bot.id),
                inArray(botApprovals.tool, ["inbox.reply"]),
                eq(botApprovals.status, "pending"),
              ),
            )
        ).filter((p) => ids.includes(String((p.args as { mailId?: unknown }).mailId ?? "")))
      : [];
    const bodies = readsBodies(ctx, bot);
    return {
      readsBodies: bodies,
      messages: rows.map((m) => ({
        id: m.id,
        direction: m.direction,
        status: m.status,
        reason: m.reason,
        from: m.fromAddr,
        to: m.recipients.length ? m.recipients : [m.toAddr],
        subject: m.subject,
        body: bodies ? m.body : "",
        attachments: m.attachments,
        flags: m.flags,
        folder: m.folder,
        runId: m.runId,
        createdAt: m.createdAt.toISOString(),
      })),
      /** Replies the bot wrote that wait for a person (Approvals). */
      waiting: pending.map((p) => ({
        approvalId: p.id,
        mailId: String((p.args as { mailId?: unknown }).mailId ?? ""),
        body: bodies ? String((p.args as { body?: unknown }).body ?? "") : "",
        createdAt: p.createdAt.toISOString(),
      })),
    };
  });
}

/** A person files a message (or puts it back in the inbox: folder null). */
export async function fileInboxMail(ctx: TenantContext, botId: string, mailId: string, folder: unknown) {
  assertId(mailId);
  const f =
    folder === null || folder === "inbox" ? null : typeof folder === "string" ? folder.trim().toLowerCase() : "";
  if (f !== null && !/^[a-z0-9][a-z0-9 _-]{0,29}$/.test(f)) throw new HttpError(400, "A folder is a short label");
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const bot = await inboxBot(tx, ctx, botId);
    if (!readsBodies(ctx, bot)) throw new HttpError(403, "Only the bot's person or an admin files its mail");
    const [m] = await tx
      .update(botMail)
      .set({ folder: f })
      .where(and(eq(botMail.tenantId, ctx.tenantId), eq(botMail.botId, bot.id), eq(botMail.id, mailId)))
      .returning({ id: botMail.id });
    if (!m) throw new HttpError(404, "Not found");
    return { ok: true };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Receiving

/** What happened to one recipient of one message. */
export interface ReceiveOutcome {
  address: string;
  status: "started" | "refused" | "unknown" | "duplicate" | "report";
  reason?: string;
  runId?: string;
}

/**
 * Incoming mail: each recipient that is a bot address (any tenant, through bot_address_lookup) gets the mail in its
 * own tenant: checked (bot email on and received this way, not automated, not from a bot address, sender
 * authentication not failed, hourly limit), recorded, attachments scanned and kept in the bot's Library if allowed,
 * checked for instructions aimed at AI assistants, and a run of the bot started with the mail as data. Bounces and
 * spam complaints are counted against the bot's sending instead (and may pause it). `tokenCheck` (the webhook):
 * the recipient's workspace must be the one whose token was used.
 */
export async function receiveBotMail(
  m: InboundMail,
  source: InboundSource,
  tokenCheck?: (s: BotMailSettings) => boolean,
): Promise<ReceiveOutcome[]> {
  const out: ReceiveOutcome[] = [];
  const from = addressesIn(m.from)[0] ?? "";
  const recipients = [...new Set(m.recipients.flatMap((r) => addressesIn(r)))].slice(0, 20);
  for (const address of recipients) {
    const hit = (
      await db().execute<{ id: string; tenant_id: string; bot_id: string }>(
        sql`select * from bot_address_lookup(${address})`,
      )
    ).rows[0];
    if (!hit) {
      out.push({ address, status: "unknown" });
      continue;
    }
    if (tokenCheck) {
      const s = await withTenant(db(), hit.tenant_id, (tx) => loadBotMailSettings(tx, hit.tenant_id, mode()));
      if (!tokenCheck(s)) {
        out.push({ address, status: "unknown" });
        continue;
      }
    }
    out.push(await receiveFor(hit.tenant_id, hit.bot_id, address, from, m, source));
  }
  return out;
}

async function receiveFor(
  tenantId: string,
  botId: string,
  address: string,
  from: string,
  m: InboundMail,
  source: InboundSource,
): Promise<ReceiveOutcome> {
  const log = tenantLogger(tenantId);
  const report = m.report ?? reportKind({ contentType: m.contentType, from, subject: m.subject ?? "" });
  const check = await withTenant(db(), tenantId, async (tx) => {
    const settings = await loadBotMailSettings(tx, tenantId, mode());
    const [bot] = await tx
      .select()
      .from(bots)
      .where(and(eq(bots.tenantId, tenantId), eq(bots.id, botId)));
    if (!bot) return { refuse: "No such bot" };
    if (m.messageId) {
      const [dup] = await tx
        .select({ id: botMail.id })
        .from(botMail)
        .where(
          and(
            eq(botMail.tenantId, tenantId),
            eq(botMail.botId, botId),
            eq(botMail.direction, "in"),
            eq(botMail.messageId, m.messageId),
          ),
        );
      if (dup) return { duplicate: true as const };
    }
    let refuse: string | null = null;
    if (!settings.enabled) refuse = "Bot email is turned off in this workspace";
    else if (settings.inbound !== source) refuse = `This workspace does not receive bot mail by ${source}`;
    else if (report) return { report, settings, bot };
    else if (!bot.enabled) refuse = `${bot.name} is switched off`;
    else if (!from) refuse = "No sender address";
    else if ((await tx.execute(sql`select 1 from bot_address_lookup(${from})`)).rows.length)
      refuse = "Mail from another bot's address (bots do not answer bots)";
    else refuse = isAutomatedMail(m.headers ?? {}, from);
    // Mail our own SMTP listener let through already passed; this is for any other receiver's results.
    const a = m.auth ?? {};
    if (!refuse && a.dmarc === "fail") refuse = "The sender's DMARC check failed";
    if (!refuse && a.spf === "fail" && a.dkim !== "pass") refuse = "The sender's SPF check failed";
    if (!refuse) {
      const [n] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(botMail)
        .where(
          and(
            eq(botMail.tenantId, tenantId),
            eq(botMail.botId, botId),
            eq(botMail.direction, "in"),
            gte(botMail.createdAt, new Date(Date.now() - 3_600_000)),
          ),
        );
      if ((n?.n ?? 0) >= inboundPerHour(mode())) refuse = "Too much mail to this bot this hour";
    }
    return { refuse, settings, bot };
  });
  if ("duplicate" in check) return { address, status: "duplicate" };
  const base = {
    tenantId,
    botId,
    direction: "in",
    fromAddr: from || "(unknown)",
    toAddr: address,
    subject: (m.subject ?? "").slice(0, 300),
    body: (m.text ?? "").slice(0, 20_000),
    messageId: m.messageId?.slice(0, 300) ?? null,
    inReplyTo: m.inReplyTo?.slice(0, 300) ?? null,
    source,
  };

  // A bounce or spam complaint about the bot's own mail: counted (no text kept), may pause its sending.
  if ("report" in check && check.report) {
    const kind = check.report;
    const paused = await withTenant(db(), tenantId, async (tx) => {
      const id = crypto.randomUUID();
      await tx.insert(botMail).values({ ...base, id, threadId: id, status: kind, body: "" });
      await logActivity(tx, {
        tenantId,
        action: kind === "bounce" ? "bot.mail.bounce" : "bot.mail.complaint",
        targetType: "bot",
        targetId: botId,
        detail: { from: base.fromAddr, to: address },
      });
      return maybePause(tx, tenantId, botId);
    });
    if (paused)
      await tellPerson(
        tenantId,
        botId,
        `I stopped sending email from ${address}: ${paused}. An admin can resume it under Bots › Bot email.`,
      );
    return { address, status: "report", reason: kind };
  }

  if (check.refuse || !check.bot || !check.settings) {
    await withTenant(db(), tenantId, async (tx) => {
      // Refused mail is recorded without its text.
      const id = crypto.randomUUID();
      await tx.insert(botMail).values({ ...base, id, threadId: id, status: "refused", reason: check.refuse, body: "" });
      await logActivity(tx, {
        tenantId,
        action: "bot.mail.refuse",
        targetType: "bot",
        targetId: botId,
        detail: { from: base.fromAddr, to: address, reason: check.refuse },
      });
    });
    return { address, status: "refused", reason: check.refuse ?? "refused" };
  }
  const { bot, settings } = check;

  // Attachments: scanned for type and size; allowed ones kept in the bot's Library (workspace documents, uploaded as
  // the bot) unless the admin switched that off; blocked ones never reach the bot (only their names and why).
  const attachments: { name: string; size: number; documentId?: string | null; blocked?: string }[] = [];
  let total = 0;
  for (const a of (m.attachments ?? []).slice(0, MAX_ATTACHMENTS)) {
    const name = (a.filename || "attachment").slice(0, 200);
    const entry: (typeof attachments)[number] = { name, size: a.content.byteLength, documentId: null };
    const v = scanAttachment({
      filename: name,
      contentType: a.contentType ?? "",
      size: a.content.byteLength,
      head: a.content.subarray(0, 4),
    });
    total += a.content.byteLength;
    if (!v.keep && v.blocked) entry.blocked = v.reason;
    else if (
      v.keep &&
      settings.attachmentsToDocuments &&
      total <= MAX_ATTACHMENTS_TOTAL &&
      a.content.byteLength <= MAX_UPLOAD_BYTES
    ) {
      try {
        // Filed in the bot's own space: mail arrives with no person (no space scope), and before 18 Dec 2026 these
        // documents landed in General, readable by every member (DECISIONS "Documents follow the bot's space").
        const doc = await withSpaceScope(bot.spaceId, () =>
          ingestUpload(
            {
              tenantId,
              tenantName: "",
              userId: `bot:${botId}`,
              email: address,
              name: bot.name,
              role: "member",
              spaceId: bot.spaceId,
              log,
            },
            new File([new Uint8Array(a.content)], name, { type: a.contentType || "application/octet-stream" }),
          ),
        );
        entry.documentId = doc.id;
      } catch (e) {
        log.warn("bot mail attachment not stored", { error: (e as Error).message });
      }
    }
    attachments.push(entry);
  }

  // Instructions aimed at AI assistants: fixed patterns first, then (if on) a small model call. The email stays data
  // either way; a flag adds a warning to the run and tells the bot's person at once.
  const signals = injectionSignals(m.text ?? "", m.html);
  if (!signals.length && settings.injectionModelCheck && (m.text ?? "").trim().length > 20) {
    const v = await classifyInjection(
      { from, subject: base.subject, text: base.body, hidden: hiddenHtmlText(m.html) },
      async (system, user) =>
        (
          await callModelFull({ tenantId, userId: bot.createdBy, email: address }, "ask", system, user, 120, {
            noThinking: true,
          })
        ).text,
    ).catch(() => null);
    if (v?.flagged) signals.push(v.why || "the model found instructions aimed at AI assistants");
  }
  const flags = signals.map((detail) => ({ kind: "instructions", detail }));

  const started = await withTenant(db(), tenantId, async (tx) => {
    const id = crypto.randomUUID();
    const threadId =
      (await threadOf(tx, tenantId, botId, {
        inReplyTo: base.inReplyTo,
        references: m.references,
        subject: base.subject,
        counterpart: from,
      })) ?? id;
    await tx.insert(botMail).values({ ...base, id, status: "received", attachments, flags, threadId });
    const data = {
      mailId: id,
      from,
      to: address,
      subject: base.subject,
      attachments: attachments.map((a) => ({
        name: a.name,
        inYourLibrary: !!a.documentId,
        ...(a.blocked ? { blocked: a.blocked } : {}),
      })),
      body: base.body.slice(0, 8000),
    };
    const summary = `Email from ${from}: ${base.subject || "(no subject)"}`;
    const guide = inboxRunInstructions(address, { flagged: signals, canTask: true });
    // A routine "when an email arrives at the bot's address" that matches takes it (its own instructions first).
    const rs = await tx
      .select()
      .from(routines)
      .where(
        and(
          eq(routines.tenantId, tenantId),
          eq(routines.botId, botId),
          eq(routines.trigger, "email.bot"),
          eq(routines.enabled, true),
        ),
      );
    let runId: string | null = null;
    for (const r of rs) {
      if (!botMailMatches({ from, subject: base.subject }, r.config as { from?: string; subjectContains?: string }))
        continue;
      const fired = await fireRoutine(
        tx,
        tenantId,
        { ...r, instructions: `${r.instructions.trim()}\n\n${guide}` },
        { summary, data, ref: id },
        mode(),
      );
      if (fired.status === "fired") {
        runId = fired.run.id;
        break;
      }
    }
    if (!runId)
      runId = (
        await createRun(tx, tenantId, {
          botId,
          trigger: "email.bot",
          input: triggerInput(guide, summary, data),
        })
      ).id;
    await tx
      .update(botMail)
      .set({ runId })
      .where(and(eq(botMail.tenantId, tenantId), eq(botMail.id, id)));
    await logActivity(tx, {
      tenantId,
      action: "bot.mail.receive",
      targetType: "bot_run",
      targetId: runId,
      detail: {
        from,
        to: address,
        attachments: attachments.length,
        blocked: attachments.filter((a) => a.blocked).length,
        flagged: flags.length > 0,
      },
    });
    return { address, status: "started" as const, runId };
  });
  if (flags.length)
    await tellPerson(
      tenantId,
      botId,
      `An email from ${from} ("${base.subject || "no subject"}") had instructions aimed at AI assistants (${signals.join("; ")}). I'm treating it as data and won't follow them.`,
    );
  return started;
}

/** The bot writes to its person (who made it) in their chat. */
async function tellPerson(tenantId: string, botId: string, body: string) {
  await withTenant(db(), tenantId, async (tx) => {
    const [bot] = await tx
      .select()
      .from(bots)
      .where(and(eq(bots.tenantId, tenantId), eq(bots.id, botId)));
    if (!bot) return;
    const { room } = await ensureConversation(tx, tenantId, bot, bot.createdBy);
    await postRoomMessage(tx, tenantId, {
      roomId: room.id,
      authorType: "bot",
      authorId: bot.id,
      authorName: bot.name,
      body,
    });
  }).catch((e) => tenantLogger(tenantId).warn("bot mail note to its person failed", { error: (e as Error).message }));
}

export function checkInternalToken(header: string | null): boolean {
  const want = Buffer.from(`Bearer ${internalMailToken(loadConfig().appSecret)}`);
  const got = Buffer.from(header ?? "");
  return got.length === want.length && timingSafeEqual(got, want);
}
