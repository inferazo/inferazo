import { createPrivateKey, randomBytes, timingSafeEqual } from "node:crypto";
import {
  askersOf,
  CHAT_PROVIDERS,
  type ChatConfig,
  type ChatProvider,
  type ChatTarget,
  chatBinding,
  chatConfig,
  chatMember,
  chatPerHour,
  chatPerUserHour,
  chatSecrets,
  createRun,
  decideApproval,
  type GitHubPayload,
  type GitHubSecrets,
  githubAsk,
  grantGitHubTools,
  httpChatSender,
  internalChatToken,
  LINK_CODE_MINUTES,
  linkCodeAddress,
  mayDecide,
  newLinkCode,
  openLinkCode,
  PROVIDER_LABEL,
  postRoomMessage,
  redeemLinkPin,
  repoKey,
  repoSettings,
  type SlackSecrets,
  slackManifest,
  slackText,
  TELEGRAM_API,
  type TeamsSecrets,
  type TelegramSecrets,
  teamsPackage,
  teamsText,
  telegramCall,
  telegramDecision,
  telegramText,
  verifyBotFrameworkJwt,
  verifyGitHub,
  verifySlack,
  verifyTelegram,
  verifyWhatsApp,
  type WhatsAppSecrets,
} from "@inferazo/bots/web";
import { loadConfig, tenantLogger } from "@inferazo/core";
import {
  botApprovals,
  botRuns,
  bots,
  chatConnections,
  chatEvents,
  chatIdentities,
  chatLinks,
  logActivity,
  member,
  rooms,
  type Tx,
  user,
  withTenant,
} from "@inferazo/db";
import { assertAllowedHost, seal } from "@inferazo/gateway";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import { assertId, isAdmin } from "./bots";
import type { TenantContext } from "./context";
import { gw } from "./gateway";
import { HttpError } from "./http";
import { db } from "./services";

/**
 * Microsoft Teams, Slack, WhatsApp and Telegram (Bots › Chat apps): connections, channel ↔ room mappings, and what arrives from
 * them. Checks and sending live in packages/bots/src/chat.ts; docs/automation.md says what a customer registers.
 */
const cfg = () => loadConfig();

export type ConnectionRow = typeof chatConnections.$inferSelect;

function publicConnection(c: ConnectionRow) {
  const base = cfg().appUrl.replace(/\/+$/, "");
  const conf = chatConfig(c.config);
  return {
    id: c.id,
    provider: c.provider,
    name: c.name,
    enabled: c.enabled,
    config: conf,
    hasSecrets: !!c.secretEnc,
    createdAt: c.createdAt,
    endpoints:
      c.provider === "slack"
        ? { events: `${base}/api/chat/slack/${c.id}/events`, interactivity: `${base}/api/chat/slack/${c.id}/actions` }
        : c.provider === "teams"
          ? { messaging: `${base}/api/chat/teams/${c.id}/messages` }
          : c.provider === "whatsapp"
            ? { webhook: `${base}/api/chat/whatsapp/${c.id}/webhook` }
            : c.provider === "github"
              ? { webhook: `${base}/api/chat/github/${c.id}/webhook` }
              : { webhook: `${base}/api/chat/telegram/${c.id}/webhook` },
    askers: askersOf(c.provider as ChatProvider, conf),
  };
}

function requireAdmin(ctx: TenantContext) {
  if (!isAdmin(ctx)) throw new HttpError(403, "Only workspace admins can connect chat apps");
}

export async function chatPage(ctx: TenantContext) {
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const conns = await tx
      .select()
      .from(chatConnections)
      .where(eq(chatConnections.tenantId, ctx.tenantId))
      .orderBy(chatConnections.createdAt);
    const links = await tx.select().from(chatLinks).where(eq(chatLinks.tenantId, ctx.tenantId));
    const events = await tx
      .select({
        id: chatEvents.id,
        connectionId: chatEvents.connectionId,
        status: chatEvents.status,
        reason: chatEvents.reason,
        externalChannel: chatEvents.externalChannel,
        externalUser: chatEvents.externalUser,
        text: chatEvents.text,
        runId: chatEvents.runId,
        createdAt: chatEvents.createdAt,
      })
      .from(chatEvents)
      .where(eq(chatEvents.tenantId, ctx.tenantId))
      .orderBy(desc(chatEvents.createdAt))
      .limit(50);
    const roomList = await tx
      .select({ id: rooms.id, slug: rooms.slug, title: rooms.title })
      .from(rooms)
      .where(eq(rooms.tenantId, ctx.tenantId));
    const people = await tx
      .select({
        id: chatIdentities.id,
        connectionId: chatIdentities.connectionId,
        externalUser: chatIdentities.externalUser,
        externalLabel: chatIdentities.externalLabel,
        userId: chatIdentities.userId,
        source: chatIdentities.source,
        email: user.email,
        name: user.name,
      })
      .from(chatIdentities)
      .innerJoin(user, eq(user.id, chatIdentities.userId))
      .where(eq(chatIdentities.tenantId, ctx.tenantId));
    const members = isAdmin(ctx)
      ? await tx
          .select({ userId: member.userId, email: user.email, name: user.name })
          .from(member)
          .innerJoin(user, eq(user.id, member.userId))
          .where(eq(member.organizationId, ctx.tenantId))
      : [];
    return {
      mode: cfg().mode,
      canEdit: isAdmin(ctx),
      connections: conns.map(publicConnection),
      links,
      events,
      rooms: roomList,
      people: isAdmin(ctx) ? people : people.filter((p) => p.userId === ctx.userId),
      members,
    };
  });
}

interface ConnectionInput {
  provider?: string;
  name?: string;
  enabled?: boolean;
  appId?: string;
  msTenantId?: string;
  teamId?: string;
  botUserId?: string;
  socketMode?: boolean;
  approvers?: string[] | string;
  defaultBotId?: string | null;
  /** Secrets: only sent when set or changed; never returned. */
  appPassword?: string;
  botToken?: string;
  signingSecret?: string;
  appToken?: string;
  phoneNumberId?: string;
  templateName?: string;
  templateLang?: string;
  polling?: boolean;
  accessToken?: string;
  appSecret?: string;
  verifyToken?: string;
  webhookSecret?: string;
  askers?: string;
  githubAppId?: string;
  githubSlug?: string;
  githubApiUrl?: string;
  privateKey?: string;
}

const list = (v: unknown) =>
  (Array.isArray(v) ? v : String(v ?? "").split(/[\s,]+/)).map((x) => String(x).trim()).filter(Boolean);

async function cleanInput(tx: Tx, tenantId: string, provider: ChatProvider, b: ConnectionInput, prev?: ChatConfig) {
  const conf: Record<string, unknown> = { ...(prev ?? {}) };
  const set = (k: keyof ConnectionInput, re: RegExp, what: string) => {
    if (b[k] === undefined) return;
    const v = String(b[k] ?? "").trim();
    if (v && !re.test(v)) throw new HttpError(400, `${what} does not look right`);
    conf[k] = v || undefined;
  };
  if (provider === "teams") {
    set("appId", /^[0-9a-f-]{36}$/i, "The Microsoft App ID");
    set("msTenantId", /^[0-9a-f-]{36}$/i, "The Microsoft Entra tenant ID");
  } else if (provider === "whatsapp") {
    set("phoneNumberId", /^\d{5,20}$/, "The WhatsApp phone number ID");
    set("templateName", /^[a-z0-9_]{1,512}$/, "The template name");
    set("templateLang", /^[a-z]{2,3}(_[A-Z]{2})?$/, "The template language");
  } else if (provider === "github") {
    set("githubAppId", /^\d{1,12}$/, "The GitHub App ID");
    set("githubSlug", /^[a-z0-9][a-z0-9-]{0,62}$/, "The GitHub App's name in its address (slug)");
    if (b.githubApiUrl !== undefined) {
      const v = String(b.githubApiUrl ?? "")
        .trim()
        .replace(/\/+$/, "");
      if (v) {
        let u: URL;
        try {
          u = new URL(v);
        } catch {
          throw new HttpError(400, "The GitHub Enterprise API address does not look right");
        }
        if (u.protocol !== "https:" && cfg().mode === "saas") throw new HttpError(400, "Use an https address");
        await assertAllowedHost(u.hostname, cfg().mode).catch((e) => {
          throw new HttpError(400, (e as Error).message);
        });
      }
      conf.githubApiUrl = v || undefined;
    }
  } else if (provider === "telegram") {
    if (b.polling !== undefined) {
      if (b.polling && cfg().mode === "saas")
        throw new HttpError(400, "Long polling is for on-prem installs; the hosted app receives Telegram's webhook");
      conf.polling = !!b.polling;
    }
    const tok = typeof b.botToken === "string" ? b.botToken.trim() : "";
    if (tok) conf.botId = tok.split(":")[0];
  } else {
    set("teamId", /^T[A-Z0-9]{4,20}$/, "The Slack team ID");
    set("botUserId", /^[UW][A-Z0-9]{4,20}$/, "The Slack bot user ID");
    if (b.socketMode !== undefined) {
      if (b.socketMode && cfg().mode === "saas")
        throw new HttpError(
          400,
          "Socket Mode is for on-prem installs; the hosted app receives Slack's events directly",
        );
      conf.socketMode = !!b.socketMode;
    }
  }
  if (b.askers !== undefined) {
    if (b.askers !== "members" && b.askers !== "anyone") throw new HttpError(400, "Pick members only or anyone");
    if (b.askers === "anyone" && provider === "github")
      throw new HttpError(400, "On GitHub only linked members start bots: public repositories are open to anyone");
    conf.askers = b.askers;
  }
  if (b.approvers !== undefined) {
    const ids = list(b.approvers);
    if (ids.some((x) => !/^[\w:-]{3,64}$/.test(x))) throw new HttpError(400, "Approvers must be user ids");
    conf.approvers = ids.slice(0, 100);
  }
  if (b.defaultBotId !== undefined) {
    if (b.defaultBotId) {
      assertId(b.defaultBotId);
      const [bot] = await tx
        .select({ id: bots.id })
        .from(bots)
        .where(and(eq(bots.tenantId, tenantId), eq(bots.id, b.defaultBotId)));
      if (!bot) throw new HttpError(400, "No such bot");
    }
    conf.defaultBotId = b.defaultBotId || undefined;
  }
  return chatConfig(conf);
}

const SECRET_KEYS: Record<ChatProvider, (keyof ConnectionInput)[]> = {
  teams: ["appPassword"],
  slack: ["botToken", "signingSecret", "appToken"],
  whatsapp: ["accessToken", "appSecret", "verifyToken"],
  telegram: ["botToken", "webhookSecret"],
  github: ["privateKey", "webhookSecret"],
};

/** A .pem pasted where the line breaks were lost (a one-line field drops them): rebuilt into PEM lines. */
export function pemFromPaste(v: string): string {
  const t = v.trim().replace(/\r\n?/g, "\n");
  const m = t.match(/^(-----BEGIN [A-Z0-9 ]+-----)([\s\S]+?)(-----END [A-Z0-9 ]+-----)$/);
  if (!m) return t;
  const body = (m[2] ?? "").replace(/\s+/g, "");
  return `${m[1]}\n${(body.match(/.{1,64}/g) ?? []).join("\n")}\n${m[3]}\n`;
}

function sealSecrets(tenantId: string, id: string, provider: ChatProvider, b: ConnectionInput, prev: string | null) {
  const old = (chatSecrets<Record<string, string>>(gw().key, tenantId, id, prev) ?? {}) as Record<string, string>;
  const next = { ...old };
  let changed = false;
  // Telegram: the webhook's secret_token is ours to choose; made once, never shown.
  if (provider === "telegram" && !old.webhookSecret && !b.webhookSecret) {
    next.webhookSecret = randomBytes(32).toString("base64url");
    changed = true;
  }
  for (const k of SECRET_KEYS[provider]) {
    const v = b[k];
    if (typeof v === "string" && v.trim()) {
      if (provider === "slack" && k === "botToken" && !/^xoxb-/.test(v.trim()))
        throw new HttpError(400, "The bot token starts with xoxb-");
      if (provider === "telegram" && k === "botToken" && !/^\d{3,15}:[\w-]{30,60}$/.test(v.trim()))
        throw new HttpError(400, "That is not a Telegram bot token (123456:ABC…) from @BotFather");
      if (k === "privateKey") {
        const pem = pemFromPaste(v);
        try {
          createPrivateKey(pem);
        } catch {
          throw new HttpError(400, "That is not a private key (.pem from the GitHub App's page)");
        }
        next[k] = pem.slice(0, 10_000);
        changed = true;
        continue;
      }
      if (provider === "github" && k === "webhookSecret" && v.trim().length < 16)
        throw new HttpError(400, "The webhook secret: at least 16 characters");
      if (provider !== "github" && k === "webhookSecret" && !/^[\w-]{16,256}$/.test(v.trim()))
        throw new HttpError(400, "The webhook secret: 16 to 256 letters, digits, _ or -");
      if (k === "appToken" && !/^xapp-/.test(v.trim()))
        throw new HttpError(400, "The app-level token starts with xapp-");
      next[k] = v.trim().slice(0, 500);
      changed = true;
    }
  }
  return changed ? seal(next, gw().key, chatBinding(tenantId, id)) : prev;
}

export async function createConnection(ctx: TenantContext, b: ConnectionInput) {
  requireAdmin(ctx);
  const provider = b.provider as ChatProvider;
  if (!CHAT_PROVIDERS.includes(provider)) throw new HttpError(400, "Pick Teams, Slack, WhatsApp, Telegram or GitHub");
  if (provider === "github" && !(b.privateKey && b.webhookSecret))
    throw new HttpError(400, "Enter the GitHub App's private key and webhook secret");
  const name =
    String(b.name ?? "")
      .trim()
      .slice(0, 80) || PROVIDER_NAME[provider];
  if (provider === "whatsapp" && !(b.accessToken && b.appSecret && b.verifyToken))
    throw new HttpError(400, "Enter the access token, the app secret and a verify token");
  if (provider === "telegram" && !b.botToken) throw new HttpError(400, "Enter the bot token from @BotFather");
  const made = await withTenant(db(), ctx.tenantId, async (tx) => {
    const id = crypto.randomUUID();
    const config = await cleanInput(tx, ctx.tenantId, provider, b);
    if (provider === "teams" && !config.appId) throw new HttpError(400, "Enter the bot's Microsoft App ID");
    if (provider === "whatsapp" && !config.phoneNumberId) throw new HttpError(400, "Enter the phone number ID");
    if (provider === "github" && !(config.githubAppId && config.githubSlug))
      throw new HttpError(400, "Enter the GitHub App ID and its slug");
    const [c] = await tx
      .insert(chatConnections)
      .values({
        id,
        tenantId: ctx.tenantId,
        provider,
        name,
        config: config as unknown as Record<string, unknown>,
        secretEnc: sealSecrets(ctx.tenantId, id, provider, b, null),
        createdBy: ctx.userId,
      })
      .returning();
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "chat.connect",
      targetType: "chat_connection",
      targetId: id,
      detail: { app: provider, name },
    });
    return c!;
  });
  const setup = await telegramSetup(made);
  return { ...publicConnection(made), ...setup };
}

const PROVIDER_NAME: Record<ChatProvider, string> = {
  teams: "Microsoft Teams",
  slack: "Slack",
  whatsapp: "WhatsApp",
  telegram: "Telegram",
  github: "GitHub",
};

const tgApi = () => process.env.TELEGRAM_API_URL || TELEGRAM_API;

/**
 * Telegram: tells Telegram where updates go. Webhook: our URL with the secret_token; long polling: no webhook (Telegram
 * refuses getUpdates while one is set). Also learns the bot's @username for mentions in groups. Never fails the save:
 * a problem comes back as words.
 */
async function telegramSetup(c: ConnectionRow): Promise<{ setupError?: string }> {
  if (c.provider !== "telegram" || !c.enabled) return {};
  const s = chatSecrets<TelegramSecrets>(gw().key, c.tenantId, c.id, c.secretEnc);
  if (!s?.botToken) return {};
  const conf = chatConfig(c.config);
  try {
    const me = await telegramCall<{ id: number; username?: string }>(tgApi(), s.botToken, "getMe", {});
    if (conf.polling) await telegramCall(tgApi(), s.botToken, "deleteWebhook", { drop_pending_updates: false });
    else
      await telegramCall(tgApi(), s.botToken, "setWebhook", {
        url: publicConnection(c).endpoints.webhook,
        secret_token: s.webhookSecret,
        allowed_updates: ["message", "callback_query"],
      });
    await withTenant(db(), c.tenantId, (tx) =>
      tx
        .update(chatConnections)
        .set({ config: { ...c.config, botId: String(me.id), botUsername: me.username ?? "" } })
        .where(and(eq(chatConnections.tenantId, c.tenantId), eq(chatConnections.id, c.id))),
    );
    return {};
  } catch (e) {
    return { setupError: (e as Error).message.slice(0, 300) };
  }
}

async function connectionFor(tx: Tx, tenantId: string, id: string) {
  assertId(id);
  const [c] = await tx
    .select()
    .from(chatConnections)
    .where(and(eq(chatConnections.tenantId, tenantId), eq(chatConnections.id, id)));
  if (!c) throw new HttpError(404, "No such connection");
  return c;
}

export async function updateConnection(ctx: TenantContext, id: string, b: ConnectionInput) {
  requireAdmin(ctx);
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const c = await connectionFor(tx, ctx.tenantId, id);
    const provider = c.provider as ChatProvider;
    const config = await cleanInput(tx, ctx.tenantId, provider, b, chatConfig(c.config));
    const [u] = await tx
      .update(chatConnections)
      .set({
        name: b.name !== undefined ? String(b.name).trim().slice(0, 80) || c.name : c.name,
        enabled: b.enabled !== undefined ? !!b.enabled : c.enabled,
        config: config as unknown as Record<string, unknown>,
        secretEnc: sealSecrets(ctx.tenantId, id, provider, b, c.secretEnc),
      })
      .where(and(eq(chatConnections.tenantId, ctx.tenantId), eq(chatConnections.id, id)))
      .returning();
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "chat.update",
      targetType: "chat_connection",
      targetId: id,
      detail: {
        app: provider,
        enabled: u!.enabled,
        approvers: config.approvers.length,
        newSecret: u!.secretEnc !== c.secretEnc,
      },
    });
    return {
      row: u!,
      again:
        u!.secretEnc !== c.secretEnc ||
        chatConfig(u!.config).polling !== chatConfig(c.config).polling ||
        (u!.enabled && !c.enabled),
    };
  }).then(async ({ row, again }) => ({ ...publicConnection(row), ...(again ? await telegramSetup(row) : {}) }));
}

export async function deleteConnection(ctx: TenantContext, id: string) {
  requireAdmin(ctx);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const c = await connectionFor(tx, ctx.tenantId, id);
    await tx.delete(chatConnections).where(and(eq(chatConnections.tenantId, ctx.tenantId), eq(chatConnections.id, id)));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "chat.disconnect",
      targetType: "chat_connection",
      targetId: id,
      detail: { app: c.provider, name: c.name },
    });
  });
}

export async function addLink(
  ctx: TenantContext,
  connectionId: string,
  b: {
    externalChannel?: string;
    label?: string;
    roomId?: string;
    botId?: string | null;
    settings?: Record<string, unknown>;
  },
) {
  requireAdmin(ctx);
  let channel = String(b.externalChannel ?? "").trim();
  const made = await withTenant(db(), ctx.tenantId, async (tx) => {
    const c = await connectionFor(tx, ctx.tenantId, connectionId);
    let settings: Record<string, unknown> = {};
    if (c.provider === "github") {
      // A repository, owner/name; its settings say which events start the bot and whether replies wait for a person.
      try {
        channel = repoKey(channel);
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
      settings = repoSettings(b.settings) as unknown as Record<string, unknown>;
    } else if (!/^[\w:@.;=-]{3,200}$/.test(channel)) throw new HttpError(400, "Enter the channel's id");
    assertId(b.roomId ?? "");
    const [room] = await tx
      .select()
      .from(rooms)
      .where(and(eq(rooms.tenantId, ctx.tenantId), eq(rooms.id, b.roomId!)));
    if (!room) throw new HttpError(400, "No such room");
    if (b.botId) {
      assertId(b.botId);
      const [bot] = await tx
        .select({ id: bots.id })
        .from(bots)
        .where(and(eq(bots.tenantId, ctx.tenantId), eq(bots.id, b.botId)));
      if (!bot) throw new HttpError(400, "No such bot");
    }
    const [l] = await tx
      .insert(chatLinks)
      .values({
        id: crypto.randomUUID(),
        tenantId: ctx.tenantId,
        connectionId: c.id,
        externalChannel: channel,
        label: String(b.label ?? "")
          .trim()
          .slice(0, 80),
        roomId: room.id,
        botId: b.botId || null,
        settings,
      })
      .onConflictDoNothing()
      .returning();
    if (!l) throw new HttpError(409, "That channel is already mapped");
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "chat.link",
      targetType: "chat_link",
      targetId: l.id,
      detail: {
        app: c.provider,
        channel: l.label || channel,
        room: room.slug,
        ...(c.provider === "github" ? { settings } : {}),
      },
    });
    return { l, provider: c.provider, botId: l.botId || chatConfig(c.config).defaultBotId || null };
  });
  // The bot that answers on a repository gets the github_app tools (a scope on the bot; its page shows it).
  if (made.provider === "github" && made.botId && (await grantGitHubTools(db(), ctx.tenantId, made.botId)))
    await withTenant(db(), ctx.tenantId, (tx) =>
      logActivity(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorEmail: ctx.email,
        action: "bot.update",
        targetType: "bot",
        targetId: made.botId!,
        detail: { added: "github_app", why: "answers on a GitHub repository" },
      }),
    );
  return made.l;
}

/** Changes a GitHub repository's settings (which events start the bot, whether replies wait for a person). */
export async function updateLink(ctx: TenantContext, connectionId: string, linkId: string, b: { settings?: unknown }) {
  requireAdmin(ctx);
  assertId(linkId);
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const settings = repoSettings((b.settings ?? {}) as Record<string, unknown>) as unknown as Record<string, unknown>;
    const [l] = await tx
      .update(chatLinks)
      .set({ settings })
      .where(
        and(eq(chatLinks.tenantId, ctx.tenantId), eq(chatLinks.connectionId, connectionId), eq(chatLinks.id, linkId)),
      )
      .returning();
    if (!l) throw new HttpError(404, "No such mapping");
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "chat.link_change",
      targetType: "chat_link",
      targetId: l.id,
      detail: { channel: l.label || l.externalChannel, settings },
    });
    return l;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// People: who someone in a chat app is in Inferazo

/** An admin links a chat app account to a member (Slack/Teams/GitHub id; the label is what the app calls them). */
export async function addIdentity(
  ctx: TenantContext,
  connectionId: string,
  b: { externalUser?: string; externalLabel?: string; userId?: string },
) {
  requireAdmin(ctx);
  const ext = String(b.externalUser ?? "").trim();
  if (!/^[\w:@.+-]{1,100}$/.test(ext)) throw new HttpError(400, "Enter their id in the chat app");
  const uid = String(b.userId ?? "");
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const c = await connectionFor(tx, ctx.tenantId, connectionId);
    if (c.provider === "github" && !/^\d{1,15}$/.test(ext))
      throw new HttpError(
        400,
        "A GitHub account is linked by its number (api.github.com/users/<login> shows it as id)",
      );
    const [m] = await tx
      .select({ userId: member.userId })
      .from(member)
      .where(and(eq(member.organizationId, ctx.tenantId), eq(member.userId, uid)));
    if (!m) throw new HttpError(400, "Pick a member of this workspace");
    const label = String(b.externalLabel ?? "")
      .trim()
      .slice(0, 120);
    const [row] = await tx
      .insert(chatIdentities)
      .values({
        id: crypto.randomUUID(),
        tenantId: ctx.tenantId,
        connectionId: c.id,
        externalUser: ext,
        externalLabel: label,
        userId: uid,
        source: "admin",
        createdBy: ctx.userId,
      })
      .onConflictDoUpdate({
        target: [chatIdentities.tenantId, chatIdentities.connectionId, chatIdentities.externalUser],
        set: { userId: uid, externalLabel: label, source: "admin", createdBy: ctx.userId },
      })
      .returning();
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "chat.identity_link",
      targetType: "chat_connection",
      targetId: c.id,
      detail: { app: c.provider, externalUser: ext, label, member: uid, by: "admin" },
    });
    return row!;
  });
}

/** An admin unlinks anyone; a member may unlink their own accounts. */
export async function removeIdentity(ctx: TenantContext, connectionId: string, identityId: string) {
  assertId(identityId);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const [row] = await tx
      .select()
      .from(chatIdentities)
      .where(
        and(
          eq(chatIdentities.tenantId, ctx.tenantId),
          eq(chatIdentities.connectionId, connectionId),
          eq(chatIdentities.id, identityId),
        ),
      );
    if (!row) throw new HttpError(404, "Not found");
    if (!isAdmin(ctx) && row.userId !== ctx.userId) throw new HttpError(403, "Only admins unlink other people");
    await tx
      .delete(chatIdentities)
      .where(and(eq(chatIdentities.tenantId, ctx.tenantId), eq(chatIdentities.id, row.id)));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "chat.identity_unlink",
      targetType: "chat_connection",
      targetId: connectionId,
      detail: { externalUser: row.externalUser, label: row.externalLabel, member: row.userId },
    });
  });
}

/** The signed-in member opens a "link your account" address: the number to send back from the chat app. */
export async function openChatLink(ctx: TenantContext, connectionId: string, code: string) {
  if (!/^[0-9a-f-]{36}$/i.test(connectionId) || !/^[\w-]{20,64}$/.test(code))
    throw new HttpError(404, "This link is not valid");
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const [c] = await tx
      .select()
      .from(chatConnections)
      .where(and(eq(chatConnections.tenantId, ctx.tenantId), eq(chatConnections.id, connectionId)));
    if (!c) throw new HttpError(404, "This link is for another workspace, or it expired. Ask the bot again.");
    const r = await openLinkCode(tx, ctx.tenantId, c.id, code, ctx.userId);
    if (!r) throw new HttpError(404, "This link expired or was already used. Write to the bot again for a new one.");
    return {
      pin: r.pin,
      app: PROVIDER_LABEL[c.provider as ChatProvider],
      connection: c.name,
      account: r.externalLabel,
    };
  });
}

export async function removeLink(ctx: TenantContext, connectionId: string, linkId: string) {
  requireAdmin(ctx);
  assertId(linkId);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const [l] = await tx
      .delete(chatLinks)
      .where(
        and(eq(chatLinks.tenantId, ctx.tenantId), eq(chatLinks.connectionId, connectionId), eq(chatLinks.id, linkId)),
      )
      .returning();
    if (!l) throw new HttpError(404, "No such mapping");
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "chat.unlink",
      targetType: "chat_link",
      targetId: l.id,
      detail: { channel: l.label || l.externalChannel },
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Receiving

/** Which workspace a messaging endpoint belongs to; the URL's id is the only thing it can name. */
export async function connectionById(id: string, provider: ChatProvider) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const hit = (
    await db().execute<{ tenant_id: string; provider: string }>(sql`select * from chat_connection_tenant(${id})`)
  ).rows[0];
  if (!hit || hit.provider !== provider) return null;
  return withTenant(db(), hit.tenant_id, async (tx) => {
    const [c] = await tx
      .select()
      .from(chatConnections)
      .where(and(eq(chatConnections.tenantId, hit.tenant_id), eq(chatConnections.id, id)));
    return c ?? null;
  });
}

export function slackSecretsOf(c: ConnectionRow) {
  return chatSecrets<SlackSecrets>(gw().key, c.tenantId, c.id, c.secretEnc);
}

export function checkSlackRequest(c: ConnectionRow, req: Request, body: string): boolean {
  const s = slackSecretsOf(c);
  return (
    !!s?.signingSecret &&
    verifySlack(
      s.signingSecret,
      req.headers.get("x-slack-request-timestamp"),
      req.headers.get("x-slack-signature"),
      body,
    )
  );
}

export async function checkTeamsRequest(
  c: ConnectionRow,
  req: Request,
  activity: TeamsActivity,
): Promise<string | null> {
  const conf = chatConfig(c.config);
  if (!conf.appId) return "no app id";
  return verifyBotFrameworkJwt(req.headers.get("authorization"), {
    appId: conf.appId,
    serviceUrl: String(activity.serviceUrl ?? ""),
    channelId: String(activity.channelId ?? ""),
    openIdUrl: process.env.BOTFRAMEWORK_OPENID_URL || undefined,
  });
}

export function checkInternalChatToken(header: string | null): boolean {
  const want = Buffer.from(`Bearer ${internalChatToken(cfg().appSecret)}`);
  const got = Buffer.from(header ?? "");
  return got.length === want.length && timingSafeEqual(got, want);
}

export const sender = () =>
  httpChatSender({
    key: gw().key,
    slackApi: process.env.SLACK_API_URL || undefined,
    botFrameworkTokenUrl: process.env.BOTFRAMEWORK_TOKEN_URL || undefined,
    serviceHosts: list(process.env.BOTFRAMEWORK_TEST_HOSTS ?? ""),
    whatsappApi: process.env.WHATSAPP_API_URL || undefined,
    telegramApi: process.env.TELEGRAM_API_URL || undefined,
    appUrl: cfg().appUrl,
  });

const target = (c: ConnectionRow, thread: Record<string, string>): ChatTarget => ({
  connection: { ...c, provider: c.provider as ChatProvider, config: chatConfig(c.config) },
  thread,
});

export interface Incoming {
  key: string;
  channel: string;
  /** dm: a direct message to the bot; channel: a mention in a channel. */
  kind: "dm" | "channel";
  user: string;
  userLabel: string;
  text: string;
  thread: Record<string, string>;
  where: string;
  /** More for the bot after the question (a GitHub issue's title and body). */
  extra?: string;
}

export interface IncomingOutcome {
  status: "started" | "refused" | "duplicate" | "ignored" | "linked";
  reason?: string;
  runId?: string;
}

/** Words for someone the connection does not know yet, with their one-time link (sent to them alone). */
function linkWords(c: ConnectionRow, url: string): string {
  return `You are not linked to a member of this Inferazo workspace yet, so the bots don't answer you. Open ${url} while signed in to Inferazo (within ${LINK_CODE_MINUTES} minutes) and send me the 6-digit number it shows. Or ask an admin to link your ${PROVIDER_LABEL[c.provider as ChatProvider]} account.`;
}

/** One message or mention from Teams or Slack: checked, recorded, and the bot started. */
export async function receiveChat(c: ConnectionRow, m: Incoming): Promise<IncomingOutcome> {
  const log = tenantLogger(c.tenantId);
  const conf = chatConfig(c.config);
  const out = await withTenant(db(), c.tenantId, async (tx) => {
    const [dup] = await tx
      .select({ id: chatEvents.id })
      .from(chatEvents)
      .where(
        and(eq(chatEvents.tenantId, c.tenantId), eq(chatEvents.connectionId, c.id), eq(chatEvents.eventKey, m.key)),
      );
    if (dup) return { status: "duplicate" as const };
    const record = async (status: string, reason: string | null, runId: string | null = null) => {
      await tx.insert(chatEvents).values({
        id: crypto.randomUUID(),
        tenantId: c.tenantId,
        connectionId: c.id,
        eventKey: m.key,
        status,
        reason,
        externalChannel: m.channel,
        externalUser: m.user,
        thread: m.thread,
        text: status === "started" ? m.text.slice(0, 8000) : "",
        runId,
      });
    };
    // Who this is in Inferazo. A 6-digit number in a private chat may finish linking their account.
    let who = await chatMember(tx, c.tenantId, c.id, m.user);
    if (!who && m.kind === "dm" && /^\d{6}$/.test(m.text.trim())) {
      const linked = await redeemLinkPin(tx, c.tenantId, c.id, m.user, m.text);
      if (linked) {
        who = await chatMember(tx, c.tenantId, c.id, m.user);
        await record("linked", null);
        await logActivity(tx, {
          tenantId: c.tenantId,
          actorId: linked,
          action: "chat.identity_link",
          targetType: "chat_connection",
          targetId: c.id,
          detail: { app: c.provider, externalUser: m.user, label: m.userLabel, by: "self" },
        });
        return {
          status: "linked" as const,
          notice: `Linked: you are ${who?.name ?? "a member"} in Inferazo here now. Ask away.`,
        };
      }
    }
    let link: typeof chatLinks.$inferSelect | undefined;
    if (m.kind === "channel") {
      [link] = await tx
        .select()
        .from(chatLinks)
        .where(
          and(
            eq(chatLinks.tenantId, c.tenantId),
            eq(chatLinks.connectionId, c.id),
            eq(chatLinks.externalChannel, m.channel),
          ),
        );
    }
    const botId = link?.botId || conf.defaultBotId;
    const [{ n }] = (await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(chatEvents)
      .where(
        and(
          eq(chatEvents.tenantId, c.tenantId),
          eq(chatEvents.connectionId, c.id),
          gte(chatEvents.createdAt, new Date(Date.now() - 3_600_000)),
        ),
      )) as [{ n: number }];
    const [{ mine }] = (await tx
      .select({ mine: sql<number>`count(*)::int` })
      .from(chatEvents)
      .where(
        and(
          eq(chatEvents.tenantId, c.tenantId),
          eq(chatEvents.connectionId, c.id),
          eq(chatEvents.externalUser, m.user),
          gte(chatEvents.createdAt, new Date(Date.now() - 3_600_000)),
        ),
      )) as [{ mine: number }];
    let refuse: string | null = null;
    let notice: string | null = null;
    const membersOnly = askersOf(c.provider as ChatProvider, conf) === "members";
    if (!m.text) refuse = "Empty message";
    else if (m.kind === "channel" && !link) refuse = "This channel is not mapped to a room";
    else if (membersOnly && !who) {
      refuse = "Not linked to an Inferazo member";
      // A one-time link, privately (GitHub has no private place: an admin links GitHub accounts).
      // Only where no one else sees it: a direct message, or Slack's message for one person in a channel.
      if (m.kind === "dm" || c.provider === "slack") {
        const code = await newLinkCode(tx, c.tenantId, c.id, m.user, m.userLabel);
        notice = linkWords(c, linkCodeAddress(cfg().appUrl, c.id, code));
      } else if (c.provider !== "github")
        notice = `${m.userLabel}: you are not linked to a member of this workspace yet. Send me a direct message to link your account.`;
    } else if (!botId) refuse = "No bot answers here (set a default bot)";
    else if (n >= chatPerHour(cfg().mode)) refuse = "Too many messages this hour";
    else if (mine >= chatPerUserHour(cfg().mode)) refuse = "Too many messages from this person this hour";
    const bot = botId
      ? (
          await tx
            .select()
            .from(bots)
            .where(and(eq(bots.tenantId, c.tenantId), eq(bots.id, botId)))
        )[0]
      : undefined;
    if (!refuse && !bot) refuse = "The bot set here no longer exists";
    if (!refuse && !bot!.enabled) refuse = `${bot!.name} is switched off`;
    if (refuse) {
      await record("refused", refuse);
      await logActivity(tx, {
        tenantId: c.tenantId,
        actorId: null,
        action: "chat.refuse",
        targetType: "chat_connection",
        targetId: c.id,
        detail: { app: c.provider, reason: refuse },
      });
      return {
        status: "refused" as const,
        reason: refuse,
        notify: c.provider !== "github" && (m.kind === "dm" || !!link),
        notice,
      };
    }
    let room: typeof rooms.$inferSelect | undefined;
    if (link) {
      [room] = await tx
        .select()
        .from(rooms)
        .where(and(eq(rooms.tenantId, c.tenantId), eq(rooms.id, link.roomId)));
      if (room)
        await postRoomMessage(tx, c.tenantId, {
          roomId: room.id,
          authorType: "user",
          authorId: `${c.provider}:${m.user}`,
          authorName: `${m.userLabel} (${PROVIDER_LABEL[c.provider as ChatProvider]})`,
          body: m.text.slice(0, 8000),
        });
    }
    const run = await createRun(tx, c.tenantId, {
      botId: bot!.id,
      trigger: `chat.${c.provider}`,
      input: `${who ? `${who.name} (${m.userLabel})` : m.userLabel} asked you ${m.where}:\n${m.text.slice(0, 8000)}${m.extra ? `\n\n${m.extra}` : ""}`,
      roomId: room?.id ?? null,
      // A linked person's run is theirs: they may decide its approvals, in Inferazo or from the chat.
      createdBy: who?.userId ?? null,
    });
    await record("started", null, run.id);
    await logActivity(tx, {
      tenantId: c.tenantId,
      actorId: null,
      action: "chat.message",
      targetType: "bot_run",
      targetId: run.id,
      detail: { app: c.provider, bot: bot!.name, where: m.kind === "dm" ? "dm" : link?.label || m.channel },
    });
    return { status: "started" as const, runId: run.id };
  });
  const o = out as IncomingOutcome & { notify?: boolean; notice?: string | null };
  if (o.status === "refused" && o.notify && o.reason) {
    const words = o.notice ?? `Not answered: ${o.reason}.`;
    const s = sender();
    await (o.notice && s.notice
      ? s.notice(target(c, m.thread), m.user, words)
      : s.text(target(c, m.thread), words)
    ).catch((e) => log.warn("chat app notice failed", { error: (e as Error).message }));
  }
  if (o.status === "linked" && o.notice)
    await sender()
      .text(target(c, m.thread), o.notice)
      .catch((e) => log.warn("chat app notice failed", { error: (e as Error).message }));
  const { notify: _n, notice: _w, ...rest } = o;
  return rest;
}

/**
 * Approve / Reject pressed in Teams or Slack. Only the admin's listed people, and only for an approval this
 * connection showed (its run started here). Returns words for the person who pressed.
 */
export async function decideFromChat(
  c: ConnectionRow,
  externalUser: string,
  userLabel: string,
  approvalId: string,
  decision: "approve" | "reject",
): Promise<{ ok: boolean; message: string }> {
  const conf = chatConfig(c.config);
  if (!/^[0-9a-f-]{36}$/i.test(approvalId)) return { ok: false, message: "That button is not valid." };
  return withTenant(db(), c.tenantId, async (tx) => {
    const [a] = await tx
      .select()
      .from(botApprovals)
      .where(and(eq(botApprovals.tenantId, c.tenantId), eq(botApprovals.id, approvalId)));
    const who = await chatMember(tx, c.tenantId, c.id, externalUser);
    const [run] = a
      ? await tx
          .select({ createdBy: botRuns.createdBy })
          .from(botRuns)
          .where(and(eq(botRuns.tenantId, c.tenantId), eq(botRuns.id, a.runId)))
      : [];
    if (!mayDecide(who, externalUser, conf, { tool: a?.tool ?? "", runCreatedBy: run?.createdBy ?? null }))
      return {
        ok: false,
        message: "Only an admin, or the person who asked the bot, can approve or reject this. Decide it in Inferazo.",
      };
    const [ev] = a
      ? await tx
          .select({ carded: chatEvents.carded })
          .from(chatEvents)
          .where(
            and(eq(chatEvents.tenantId, c.tenantId), eq(chatEvents.connectionId, c.id), eq(chatEvents.runId, a.runId)),
          )
      : [];
    if (!a || !ev?.carded.includes(a.id)) return { ok: false, message: "That approval is not one shown here." };
    // Decided as the linked member when there is one (their name in the activity log), else as the listed approver.
    const done = await decideApproval(
      tx,
      c.tenantId,
      a.id,
      decision,
      who
        ? { id: who.userId, email: `${who.email} (${PROVIDER_LABEL[c.provider as ChatProvider]})` }
        : {
            id: `${c.provider}:${externalUser}`,
            email: `${userLabel} (${PROVIDER_LABEL[c.provider as ChatProvider]})`,
          },
    );
    if (!done) return { ok: false, message: "Someone already decided this one." };
    return {
      ok: true,
      message: `${userLabel} ${decision === "approve" ? "approved" : "rejected"}: ${a.summary ?? a.tool}`,
    };
  });
}

/** Records the Slack team on the first signed event when the admin left it empty; refuses another team after. */
export async function slackTeamMatches(c: ConnectionRow, teamId: string | undefined): Promise<boolean> {
  const conf = chatConfig(c.config);
  if (!teamId) return true;
  if (conf.teamId) return conf.teamId === teamId;
  await withTenant(db(), c.tenantId, (tx) =>
    tx
      .update(chatConnections)
      .set({ config: { ...c.config, teamId } })
      .where(and(eq(chatConnections.tenantId, c.tenantId), eq(chatConnections.id, c.id))),
  );
  return true;
}

// ---------------------------------------------------------------------------------------------------------------
// Slack payloads (Events API over HTTP, or forwarded from the worker's Socket Mode client)

interface SlackEnvelope {
  type?: string;
  challenge?: string;
  team_id?: string;
  event_id?: string;
  event?: {
    type?: string;
    subtype?: string;
    bot_id?: string;
    user?: string;
    text?: string;
    channel?: string;
    channel_type?: string;
    ts?: string;
    thread_ts?: string;
  };
}

export async function handleSlackEvent(c: ConnectionRow, b: SlackEnvelope): Promise<unknown> {
  if (b.type === "url_verification") return { challenge: String(b.challenge ?? "") };
  if (b.type !== "event_callback" || !b.event) return { ok: true };
  if (!(await slackTeamMatches(c, b.team_id))) return { ignored: "another Slack workspace" };
  const e = b.event;
  const conf = chatConfig(c.config);
  // Never our own (or any bot's) messages, edits or joins: no loops.
  if (e.bot_id || e.subtype || !e.user || e.user === conf.botUserId) return { ignored: "not a person's message" };
  const dm = e.type === "message" && e.channel_type === "im";
  if (e.type !== "app_mention" && !dm) return { ignored: "not a mention" };
  const out = await receiveChat(c, {
    key: b.event_id || `${e.channel}:${e.ts}`,
    channel: String(e.channel ?? ""),
    kind: dm ? "dm" : "channel",
    user: e.user,
    userLabel: `<@${e.user}>`,
    text: slackText(String(e.text ?? ""), conf.botUserId).slice(0, 8000),
    thread: dm
      ? { channel: String(e.channel), dm: "1", ...(e.thread_ts ? { threadTs: e.thread_ts } : {}) }
      : { channel: String(e.channel), threadTs: String(e.thread_ts || e.ts) },
    where: dm ? "in a direct message on Slack" : "in a Slack channel",
  });
  return out;
}

interface SlackAction {
  type?: string;
  user?: { id?: string; username?: string; name?: string };
  team?: { id?: string };
  actions?: { action_id?: string; value?: string }[];
  response_url?: string;
}

function responseUrlAllowed(u: string): boolean {
  try {
    const url = new URL(u);
    const test = process.env.SLACK_API_URL ? new URL(process.env.SLACK_API_URL).host : null;
    return (url.protocol === "https:" && url.hostname === "hooks.slack.com") || (test !== null && url.host === test);
  } catch {
    return false;
  }
}

export async function handleSlackAction(c: ConnectionRow, p: SlackAction): Promise<unknown> {
  if (p.type !== "block_actions") return { ok: true };
  if (!(await slackTeamMatches(c, p.team?.id))) return { ignored: "another Slack workspace" };
  const act = p.actions?.[0];
  const decision = act?.action_id === "iz_approve" ? "approve" : act?.action_id === "iz_reject" ? "reject" : null;
  if (!decision || !p.user?.id) return { ok: true };
  const r = await decideFromChat(c, p.user.id, `<@${p.user.id}>`, String(act?.value ?? ""), decision);
  if (p.response_url && responseUrlAllowed(p.response_url)) {
    await fetch(p.response_url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        r.ok
          ? { replace_original: true, text: r.message }
          : { replace_original: false, response_type: "ephemeral", text: r.message },
      ),
      signal: AbortSignal.timeout(10_000),
    }).catch((e) => tenantLogger(c.tenantId).warn("Slack response failed", { error: (e as Error).message }));
  }
  return r;
}

// ---------------------------------------------------------------------------------------------------------------
// Teams activities

export interface TeamsActivity {
  type?: string;
  id?: string;
  channelId?: string;
  serviceUrl?: string;
  text?: string;
  value?: { iz?: string; approvalId?: string };
  from?: { id?: string; name?: string; aadObjectId?: string };
  recipient?: { id?: string };
  conversation?: { id?: string; conversationType?: string; tenantId?: string };
  channelData?: { channel?: { id?: string }; tenant?: { id?: string } };
}

export async function handleTeamsActivity(c: ConnectionRow, a: TeamsActivity): Promise<unknown> {
  if (a.type !== "message") return { ok: true };
  const conf = chatConfig(c.config);
  const tenant = a.conversation?.tenantId || a.channelData?.tenant?.id;
  if (conf.msTenantId && tenant !== conf.msTenantId) return { ignored: "another Microsoft tenant" };
  if (!a.from?.id || a.from.id === a.recipient?.id) return { ignored: "not a person's message" };
  const user = a.from.aadObjectId || a.from.id;
  const label = String(a.from.name || "Someone").slice(0, 80);
  const thread: Record<string, string> = {
    serviceUrl: String(a.serviceUrl ?? ""),
    conversationId: String(a.conversation?.id ?? ""),
    activityId: String(a.id ?? ""),
    ...(a.conversation?.conversationType === "personal" ? { dm: "1" } : {}),
  };
  if (a.value?.iz === "approve" || a.value?.iz === "reject") {
    const r = await decideFromChat(c, user, label, String(a.value.approvalId ?? ""), a.value.iz);
    await sender()
      .text(target(c, thread), r.message)
      .catch((e) => tenantLogger(c.tenantId).warn("Teams notice failed", { error: (e as Error).message }));
    return r;
  }
  const dm = a.conversation?.conversationType === "personal";
  const channel = dm ? "" : String(a.channelData?.channel?.id ?? a.conversation?.id ?? "").split(";")[0]!;
  return receiveChat(c, {
    key: String(a.id ?? `${a.conversation?.id}`),
    channel,
    kind: dm ? "dm" : "channel",
    user,
    userLabel: label,
    text: teamsText(String(a.text ?? "")).slice(0, 8000),
    thread,
    where: dm ? "in a direct message on Teams" : "in a Teams channel",
  });
}

export type { TeamsSecrets };

// ---------------------------------------------------------------------------------------------------------------
// WhatsApp Business (Cloud API webhooks)

export function whatsappSecretsOf(c: ConnectionRow) {
  return chatSecrets<WhatsAppSecrets>(gw().key, c.tenantId, c.id, c.secretEnc);
}

/** Meta's webhook check (GET): the verify token the admin typed in both places; answers the challenge. */
export function whatsappVerify(c: ConnectionRow, q: URLSearchParams): string | null {
  const s = whatsappSecretsOf(c);
  const tok = q.get("hub.verify_token") ?? "";
  if (q.get("hub.mode") !== "subscribe" || !s?.verifyToken) return null;
  const a = Buffer.from(s.verifyToken);
  const b = Buffer.from(tok);
  return a.length === b.length && timingSafeEqual(a, b) ? (q.get("hub.challenge") ?? "") : null;
}

export function checkWhatsAppRequest(c: ConnectionRow, req: Request, body: string): boolean {
  const s = whatsappSecretsOf(c);
  return !!s?.appSecret && verifyWhatsApp(s.appSecret, req.headers.get("x-hub-signature-256"), body);
}

interface WaMessage {
  from?: string;
  id?: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  interactive?: { type?: string; button_reply?: { id?: string; title?: string } };
  button?: { payload?: string; text?: string };
}
interface WaEnvelope {
  object?: string;
  entry?: {
    changes?: {
      field?: string;
      value?: {
        metadata?: { phone_number_id?: string };
        contacts?: { wa_id?: string; profile?: { name?: string } }[];
        messages?: WaMessage[];
      };
    }[];
  }[];
}

/**
 * One signed WhatsApp webhook delivery: text messages start the default bot, Approve/Reject replies decide. Delivery
 * receipts (statuses), other numbers' messages, media and anything older than a day are left alone: no loops (our own
 * sends only ever come back as statuses) and no replays of old deliveries.
 */
export async function handleWhatsApp(c: ConnectionRow, b: WaEnvelope): Promise<unknown[]> {
  const conf = chatConfig(c.config);
  const out: unknown[] = [];
  if (b.object !== "whatsapp_business_account") return out;
  for (const e of b.entry ?? [])
    for (const ch of e.changes ?? []) {
      const v = ch.value;
      if (ch.field !== "messages" || !v?.messages?.length) continue;
      if (v.metadata?.phone_number_id !== conf.phoneNumberId) {
        out.push({ ignored: "another phone number" });
        continue;
      }
      for (const m of v.messages) {
        if (!m.from || !/^\d{5,20}$/.test(m.from) || !m.id) continue;
        if (Number(m.timestamp) && Date.now() / 1000 - Number(m.timestamp) > 24 * 3600) {
          out.push({ ignored: "too old" });
          continue;
        }
        const name = v.contacts?.find((x) => x.wa_id === m.from)?.profile?.name;
        const label = String(name || `+${m.from}`).slice(0, 80);
        const thread = { to: m.from, messageId: m.id };
        const press = m.interactive?.button_reply?.id ?? m.button?.payload;
        const d = /^iz:(approve|reject):([0-9a-f-]{36})$/.exec(press ?? "");
        if (d) {
          const r = await decideFromChat(c, m.from, label, d[2]!, d[1] as "approve" | "reject");
          await sender()
            .text(target(c, { ...thread, lastInbound: String(Date.now()) }), r.message)
            .catch((err) => tenantLogger(c.tenantId).warn("WhatsApp notice failed", { error: (err as Error).message }));
          out.push(r);
          continue;
        }
        if (m.type !== "text") {
          out.push({ ignored: "not a text message" });
          continue;
        }
        out.push(
          await receiveChat(c, {
            key: m.id,
            channel: "",
            kind: "dm",
            user: m.from,
            userLabel: label,
            text: String(m.text?.body ?? "")
              .trim()
              .slice(0, 8000),
            thread: { ...thread, lastInbound: String(Date.now()) },
            where: "in a WhatsApp message",
          }),
        );
      }
    }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Telegram (webhook, or forwarded from the worker's long polling)

export function checkTelegramRequest(c: ConnectionRow, req: Request): boolean {
  const s = chatSecrets<TelegramSecrets>(gw().key, c.tenantId, c.id, c.secretEnc);
  return !!s?.webhookSecret && verifyTelegram(s.webhookSecret, req.headers.get("x-telegram-bot-api-secret-token"));
}

interface TgUser {
  id?: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}
interface TgMessage {
  message_id?: number;
  from?: TgUser;
  chat?: { id?: number; type?: string; title?: string };
  date?: number;
  text?: string;
  reply_to_message?: { from?: TgUser };
}
export interface TgUpdate {
  update_id?: number;
  message?: TgMessage;
  callback_query?: { id?: string; from?: TgUser; data?: string; message?: TgMessage };
}

const tgName = (u: TgUser | undefined) =>
  String([u?.first_name, u?.last_name].filter(Boolean).join(" ") || (u?.username ? `@${u.username}` : "Someone")).slice(
    0,
    80,
  );

/**
 * One Telegram update. Private chats go to the default bot; in a group only a mention of the bot, a reply to it or
 * /ask starts it (and the group must be mapped). Bots (ours included) are never answered.
 */
export async function handleTelegram(c: ConnectionRow, u: TgUpdate): Promise<unknown> {
  const conf = chatConfig(c.config);
  const tok = () => chatSecrets<TelegramSecrets>(gw().key, c.tenantId, c.id, c.secretEnc)?.botToken ?? "";
  if (u.callback_query) {
    const q = u.callback_query;
    if (!q.from?.id || q.from.is_bot) return { ignored: "not a person" };
    const d = telegramDecision(q.data);
    if (!d) return { ok: true };
    const r = await decideFromChat(c, String(q.from.id), tgName(q.from), d.id, d.decision);
    await telegramCall(tgApi(), tok(), "answerCallbackQuery", {
      callback_query_id: q.id,
      text: r.message.slice(0, 190),
    }).catch(() => {});
    if (r.ok && q.message?.chat?.id !== undefined)
      await sender()
        .text(target(c, { chatId: String(q.message.chat.id) }), r.message)
        .catch(() => {});
    return r;
  }
  const m = u.message;
  if (!m?.from?.id || !m.chat?.id || m.message_id === undefined) return { ok: true };
  if (m.from.is_bot || String(m.from.id) === conf.botId) return { ignored: "not a person's message" };
  if (typeof m.text !== "string") return { ignored: "not a text message" };
  if (m.date && Date.now() / 1000 - m.date > 24 * 3600) return { ignored: "too old" };
  const dm = m.chat.type === "private";
  if (!dm) {
    const mentioned =
      (conf.botUsername && new RegExp(`@${conf.botUsername.replace(/[^\w]/g, "")}\\b`, "i").test(m.text)) ||
      /^\/ask(@\w+)?\b/i.test(m.text) ||
      (conf.botId && String(m.reply_to_message?.from?.id) === conf.botId);
    if (!mentioned) return { ignored: "not a mention" };
  }
  return receiveChat(c, {
    key: `${m.chat.id}:${m.message_id}`,
    channel: dm ? "" : String(m.chat.id),
    kind: dm ? "dm" : "channel",
    user: String(m.from.id),
    userLabel: tgName(m.from),
    text: telegramText(m.text, conf.botUsername).slice(0, 8000),
    thread: { chatId: String(m.chat.id), messageId: String(m.message_id) },
    where: dm ? "in a direct message on Telegram" : `in the Telegram group ${m.chat.title ?? ""}`.trim(),
  });
}

// ---------------------------------------------------------------------------------------------------------------
// GitHub (the office's own GitHub App)

export function checkGitHubRequest(c: ConnectionRow, req: Request, body: string): boolean {
  const s = chatSecrets<GitHubSecrets>(gw().key, c.tenantId, c.id, c.secretEnc);
  return verifyGitHub(s?.webhookSecret ?? "", req.headers.get("x-hub-signature-256"), body);
}

/** One webhook delivery: a mention, a new issue or a label may start the repository's bot. */
export async function handleGitHub(c: ConnectionRow, event: string, delivery: string, p: GitHubPayload) {
  if (!c.enabled) return { status: "ignored", reason: "GitHub is turned off here" };
  if (event === "ping") return { status: "ignored", reason: "ping" };
  const conf = chatConfig(c.config);
  let repo = "";
  try {
    repo = repoKey(p.repository?.full_name);
  } catch {
    return { status: "ignored", reason: "no repository" };
  }
  const [link] = await withTenant(db(), c.tenantId, (tx) =>
    tx
      .select({ settings: chatLinks.settings })
      .from(chatLinks)
      .where(
        and(eq(chatLinks.tenantId, c.tenantId), eq(chatLinks.connectionId, c.id), eq(chatLinks.externalChannel, repo)),
      ),
  );
  const ask = githubAsk(event, p, conf, link ? repoSettings(link.settings) : null);
  if ("ignored" in ask) return { status: "ignored", reason: ask.ignored };
  return receiveChat(c, {
    key: `gh:${delivery}`,
    channel: ask.repo,
    kind: "channel",
    user: ask.user,
    userLabel: `@${ask.login}`,
    text: ask.text,
    thread: ask.thread,
    where: ask.where,
    extra: ask.extra,
  });
}

/** The Slack app manifest (JSON) or the Teams app package (zip) for one connection, addresses filled in. */
export async function chatManifest(ctx: TenantContext, id: string) {
  requireAdmin(ctx);
  const c = await withTenant(db(), ctx.tenantId, (tx) => connectionFor(tx, ctx.tenantId, id));
  const conf = chatConfig(c.config);
  const m = { id: c.id, name: c.name, config: { appId: conf.appId, socketMode: conf.socketMode } };
  if (c.provider === "slack")
    return {
      kind: "json" as const,
      name: "slack-manifest.json",
      body: JSON.stringify(slackManifest(m, cfg().appUrl, c.name), null, 2),
    };
  if (c.provider === "teams")
    return { kind: "zip" as const, name: "teams-app.zip", body: teamsPackage(m, cfg().appUrl, c.name) };
  throw new HttpError(400, "Only Slack and Teams have an app manifest");
}
