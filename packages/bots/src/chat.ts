/**
 * Microsoft Teams, Slack, WhatsApp Business and Telegram as places to talk to bots (docs/automation.md).
 *
 * A workspace admin connects a Teams bot (Azure Bot registration) or a Slack app; a Teams or Slack channel is mapped
 * to a room. An @mention there (or a direct message to the bot) starts a run of the room's bot with the same runtime
 * as the room; when the run ends its answer goes back in-thread. An approval the run waits for is shown there as
 * Approve / Reject buttons (Slack Block Kit, a Teams Adaptive Card) that only the admin's listed people may press.
 *
 * What comes in is checked first: Slack's signing secret (v0 HMAC over timestamp and body, 5 minutes), Bot
 * Framework's JWT (RS256 against Microsoft's published keys, audience = the app id, issuer, expiry, the service URL
 * claim and the key's channel endorsement), WhatsApp's X-Hub-Signature-256 (HMAC-SHA256 of the body with the Meta
 * app secret) and Telegram's X-Telegram-Bot-Api-Secret-Token header (the secret given to setWebhook; or no inbound
 * request at all when the worker long-polls getUpdates on-prem). No SDK is needed; all are small and checked here.
 *
 * WhatsApp's 24-hour customer-service window: a free-form reply (text, buttons) may only be sent within 24 hours
 * of the person's last message; after that only an approved template message may be sent. The sender knows the
 * last message's time (thread.lastInbound) and uses the admin's template, or refuses with plain words.
 */
import {
  createHash,
  createHmac,
  createPublicKey,
  randomBytes,
  randomInt,
  verify as rsaVerify,
  timingSafeEqual,
} from "node:crypto";
import {
  botApprovals,
  botRuns,
  bots,
  chatConnections,
  chatEvents,
  chatIdentities,
  chatLinkCodes,
  type Db,
  member,
  type Tx,
  user,
  withTenant,
} from "@inferazo/db";
import { binding, unseal } from "@inferazo/gateway";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { ROUTINES_TOOLS } from "./routines-tool";
import { SKILLS_SAVE } from "./skills";

export type ChatProvider = "teams" | "slack" | "whatsapp" | "telegram" | "github";
export const CHAT_PROVIDERS: ChatProvider[] = ["teams", "slack", "whatsapp", "telegram", "github"];
export const PROVIDER_LABEL: Record<ChatProvider, string> = {
  teams: "Teams",
  slack: "Slack",
  whatsapp: "WhatsApp",
  telegram: "Telegram",
  github: "GitHub",
};

/**
 * Who may start a bot from a chat app. members: only people linked to a workspace member (chat_identities); anyone
 * else is refused and, in a private chat, sent a one-time link to link their account. anyone: everyone who can reach
 * the app (the behaviour before identities; WhatsApp and Telegram default to it, for clients writing in).
 */
export type ChatAskers = "members" | "anyone";
export const defaultAskers = (p: ChatProvider): ChatAskers =>
  p === "whatsapp" || p === "telegram" ? "anyone" : "members";

export interface ChatConfig {
  /** Teams: the bot's Microsoft App ID (the token audience). */
  appId?: string;
  /** Teams: the customer's Microsoft Entra tenant id; activities from any other tenant are refused. */
  msTenantId?: string;
  /** Slack: the workspace (team) id; learnt from the first signed event when left empty. */
  teamId?: string;
  /** Slack: the bot's own user id (U…), so its own messages never start it. */
  botUserId?: string;
  /** Slack: receive over Socket Mode (on-prem behind a firewall) instead of the Events API. */
  socketMode?: boolean;
  /** Slack user ids / Teams Entra object ids allowed to press Approve and Reject. */
  approvers: string[];
  /** The bot that answers direct messages and channels mapped without a bot of their own. */
  defaultBotId?: string;
  /** WhatsApp: the Cloud API phone number id the messages arrive on and are sent from. */
  phoneNumberId?: string;
  /** WhatsApp: an approved template (one body variable) for answers outside the 24-hour window; none = not sent. */
  templateName?: string;
  /** WhatsApp: the template's language code (en_US unless set). */
  templateLang?: string;
  /** Telegram: the bot's numeric id (the part of the token before the colon) and @username. */
  botId?: string;
  botUsername?: string;
  /** Telegram: the worker long-polls getUpdates (on-prem; nothing needs to be reachable) instead of a webhook. */
  polling?: boolean;
  /** Who may start a bot here (defaultAskers when unset). */
  askers?: ChatAskers;
  /** GitHub: the GitHub App's id (a number) and its slug: people mention @<slug>, it posts as <slug>[bot]. */
  githubAppId?: string;
  githubSlug?: string;
  /** GitHub Enterprise Server: its API address (https://github.example.com/api/v3); empty = github.com. */
  githubApiUrl?: string;
}

export interface SlackSecrets {
  botToken: string;
  signingSecret: string;
  appToken?: string;
}
export interface TeamsSecrets {
  appPassword: string;
}
export interface WhatsAppSecrets {
  accessToken: string;
  appSecret: string;
  /** The verify token typed into Meta's webhook settings (GET hub.verify_token). */
  verifyToken: string;
}
export interface GitHubSecrets {
  /** The GitHub App's private key (PEM), used only to sign the short app token. */
  privateKey: string;
  /** The GitHub App's webhook secret: X-Hub-Signature-256 is checked with it. */
  webhookSecret: string;
}
export interface TelegramSecrets {
  botToken: string;
  /** Sent by Telegram in X-Telegram-Bot-Api-Secret-Token on every webhook call. */
  webhookSecret: string;
}

const str = (v: unknown, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");

export function chatConfig(raw: Record<string, unknown> | null | undefined): ChatConfig {
  const r = raw ?? {};
  return {
    appId: str(r.appId) || undefined,
    msTenantId: str(r.msTenantId) || undefined,
    teamId: str(r.teamId) || undefined,
    botUserId: str(r.botUserId) || undefined,
    socketMode: r.socketMode === true,
    approvers: Array.isArray(r.approvers)
      ? [...new Set(r.approvers.map((x) => str(x)).filter(Boolean))].slice(0, 100)
      : [],
    defaultBotId: str(r.defaultBotId) || undefined,
    phoneNumberId: str(r.phoneNumberId) || undefined,
    templateName: str(r.templateName) || undefined,
    templateLang: str(r.templateLang) || undefined,
    botId: str(r.botId) || undefined,
    botUsername: str(r.botUsername) || undefined,
    polling: r.polling === true,
    askers: r.askers === "members" || r.askers === "anyone" ? r.askers : undefined,
    githubAppId: str(r.githubAppId) || undefined,
    githubSlug: str(r.githubSlug) || undefined,
    githubApiUrl: str(r.githubApiUrl) || undefined,
  };
}

/** Who may start a bot on this connection (the admin's choice, else the provider's default). */
export function askersOf(provider: ChatProvider, c: ChatConfig): ChatAskers {
  return c.askers ?? defaultAskers(provider);
}

export const chatBinding = (tenantId: string, connectionId: string) => binding(tenantId, `chat:${connectionId}`);

export function chatSecrets<T>(key: Buffer, tenantId: string, connectionId: string, blob: string | null): T | null {
  if (!blob) return null;
  return unseal<T>(blob, key, chatBinding(tenantId, connectionId)) as T;
}

/** Messages and mentions a connection takes in an hour. */
export const chatPerHour = (mode: "saas" | "onprem") => (mode === "saas" ? 60 : 600);
/** Messages one person may send a connection in an hour (a phone number or chat can't flood the workspace). */
export const chatPerUserHour = (mode: "saas" | "onprem") => (mode === "saas" ? 20 : 120);

/** Bearer token from the worker (Slack Socket Mode) to the web app. */
export function internalChatToken(appSecret: string): string {
  return createHmac("sha256", appSecret).update("inferazo:chat-inbound:v1").digest("hex");
}

// ---------------------------------------------------------------------------------------------------------------
// Slack

export function slackSignature(secret: string, ts: string, body: string): string {
  return `v0=${createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`;
}

export function verifySlack(
  secret: string,
  ts: string | null,
  sig: string | null,
  body: string,
  now = Date.now(),
): boolean {
  if (!secret || !ts || !sig || !/^\d+$/.test(ts)) return false;
  if (Math.abs(now / 1000 - Number(ts)) > 300) return false;
  const want = Buffer.from(slackSignature(secret, ts, body));
  const got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
}

/** The words of a mention: the bot's own <@U…> removed, other people's left as @U…. */
export function slackText(text: string, botUserId?: string): string {
  return text
    .replace(/<@([A-Z0-9]+)(\|[^>]*)?>/g, (_m, id: string) => (id === botUserId ? "" : `@${id}`))
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, "$2 ($1)")
    .replace(/<(https?:[^>]+)>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
}

export interface ApprovalCard {
  id: string;
  botName: string;
  tool: string;
  summary: string;
  /**
   * Whether the person who asked may decide it here (linked to an admin, or the asker of the run; or a listed
   * approver). Without it the chat shows no buttons, only where to decide in Inferazo.
   */
  canPress?: boolean;
  /** The chat app's id of the person who asked (Slack: the buttons go to them alone, as a message only they see). */
  asker?: string;
  /** The asker is a member: they are told where to decide in Inferazo (clients on WhatsApp/Telegram never are). */
  forMember?: boolean;
}

/** Where a person decides an approval in Inferazo. */
export const approvalsLink = (appUrl: string | undefined) => `${(appUrl ?? "").replace(/\/+$/, "")}/approvals`;

export function slackApprovalBlocks(a: ApprovalCard) {
  return [
    {
      type: "section",
      text: { type: "mrkdwn", text: `*${escSlack(a.botName)} is waiting for approval*\n${escSlack(a.summary)}` },
    },
    {
      type: "actions",
      block_id: `iz_approval:${a.id}`,
      elements: [
        {
          type: "button",
          style: "primary",
          text: { type: "plain_text", text: "Approve" },
          action_id: "iz_approve",
          value: a.id,
        },
        {
          type: "button",
          style: "danger",
          text: { type: "plain_text", text: "Reject" },
          action_id: "iz_reject",
          value: a.id,
        },
      ],
    },
  ];
}

const escSlack = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// ---------------------------------------------------------------------------------------------------------------
// Teams (Bot Framework)

export function teamsText(text: string): string {
  return text
    .replace(/<at>[^<]*<\/at>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

export function teamsApprovalCard(a: ApprovalCard) {
  return {
    contentType: "application/vnd.microsoft.card.adaptive",
    content: {
      type: "AdaptiveCard",
      $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
      version: "1.4",
      body: [
        { type: "TextBlock", text: `${a.botName} is waiting for approval`, weight: "Bolder", wrap: true },
        { type: "TextBlock", text: a.summary, wrap: true },
      ],
      actions: [
        { type: "Action.Submit", title: "Approve", data: { iz: "approve", approvalId: a.id } },
        { type: "Action.Submit", title: "Reject", data: { iz: "reject", approvalId: a.id } },
      ],
    },
  };
}

export const BOTFRAMEWORK_OPENID = "https://login.botframework.com/v1/.well-known/openidconfiguration";
const BOTFRAMEWORK_ISSUER = "https://api.botframework.com";

interface Jwk {
  kid: string;
  kty: string;
  n: string;
  e: string;
  endorsements?: string[];
}
const jwksCache = new Map<string, { at: number; keys: Jwk[] }>();

async function botFrameworkKeys(openIdUrl: string, f: typeof fetch, fresh = false): Promise<Jwk[]> {
  const c = jwksCache.get(openIdUrl);
  if (c && !fresh && Date.now() - c.at < 3_600_000) return c.keys;
  const meta = (await (await f(openIdUrl, { signal: AbortSignal.timeout(10_000) })).json()) as { jwks_uri?: string };
  if (!meta.jwks_uri) throw new Error("no jwks_uri");
  const jwks = (await (await f(meta.jwks_uri, { signal: AbortSignal.timeout(10_000) })).json()) as { keys?: Jwk[] };
  const keys = jwks.keys ?? [];
  jwksCache.set(openIdUrl, { at: Date.now(), keys });
  return keys;
}

const b64url = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");

export interface BotFrameworkCheck {
  appId: string;
  serviceUrl: string;
  channelId: string;
  openIdUrl?: string;
  fetch?: typeof fetch;
  now?: number;
}

/** Checks the Authorization header of a Bot Framework request. Returns null when good, else why not. */
export async function verifyBotFrameworkJwt(auth: string | null, c: BotFrameworkCheck): Promise<string | null> {
  const m = /^Bearer\s+([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(auth ?? "");
  if (!m) return "no token";
  const [, h, p, s] = m as unknown as [string, string, string, string];
  let header: { alg?: string; kid?: string };
  let claims: Record<string, unknown>;
  try {
    header = JSON.parse(b64url(h).toString("utf8"));
    claims = JSON.parse(b64url(p).toString("utf8"));
  } catch {
    return "unreadable token";
  }
  if (header.alg !== "RS256" || !header.kid) return "wrong algorithm";
  const f = c.fetch ?? fetch;
  const url = c.openIdUrl ?? BOTFRAMEWORK_OPENID;
  let keys = await botFrameworkKeys(url, f);
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    keys = await botFrameworkKeys(url, f, true);
    jwk = keys.find((k) => k.kid === header.kid);
  }
  if (!jwk) return "unknown key";
  if (jwk.endorsements && !jwk.endorsements.includes(c.channelId)) return "key not endorsed for this channel";
  const pub = createPublicKey({ key: { kty: jwk.kty, n: jwk.n, e: jwk.e }, format: "jwk" });
  if (!rsaVerify("RSA-SHA256", Buffer.from(`${h}.${p}`), pub, b64url(s))) return "bad signature";
  const now = (c.now ?? Date.now()) / 1000;
  if (claims.iss !== BOTFRAMEWORK_ISSUER) return "wrong issuer";
  if (claims.aud !== c.appId) return "wrong audience";
  if (typeof claims.exp !== "number" || claims.exp + 300 < now) return "expired";
  if (typeof claims.nbf === "number" && claims.nbf - 300 > now) return "not yet valid";
  if (claims.serviceurl !== c.serviceUrl) return "service URL does not match";
  return null;
}

/** Where Teams replies may go: Microsoft's Bot Framework hosts only (plus hosts an operator adds for tests). */
export function teamsServiceUrlAllowed(url: string, extraHosts: string[] = []): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (extraHosts.includes(u.host)) return true;
  if (u.protocol !== "https:") return false;
  return /(^|\.)(botframework\.com|trafficmanager\.net|teams\.microsoft\.com|botframework\.azure\.us)$/.test(
    u.hostname,
  );
}

// ---------------------------------------------------------------------------------------------------------------
// WhatsApp Business (Cloud API)

export function whatsappSignature(appSecret: string, body: string): string {
  return `sha256=${createHmac("sha256", appSecret).update(body).digest("hex")}`;
}

export function verifyWhatsApp(appSecret: string, sig: string | null, body: string): boolean {
  if (!appSecret || !sig) return false;
  const want = Buffer.from(whatsappSignature(appSecret, body));
  const got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
}

/** 24 hours after the person's last message WhatsApp only takes template messages. */
export const WHATSAPP_WINDOW_MS = 24 * 3600_000;
export const whatsappWindowOpen = (lastInbound: string | undefined, now = Date.now()) =>
  !!lastInbound && /^\d+$/.test(lastInbound) && now - Number(lastInbound) < WHATSAPP_WINDOW_MS;

export function whatsappApproval(to: string, a: ApprovalCard) {
  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: `${a.botName} is waiting for approval:\n${a.summary}`.slice(0, 1024) },
      action: {
        buttons: [
          { type: "reply", reply: { id: `iz:approve:${a.id}`, title: "Approve" } },
          { type: "reply", reply: { id: `iz:reject:${a.id}`, title: "Reject" } },
        ],
      },
    },
  };
}

/** Text in pieces a platform takes (WhatsApp and Telegram: 4096 characters), split at line ends where possible. */
export function splitText(text: string, max = 4096): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest) out.push(rest);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Telegram (Bot API)

export function verifyTelegram(secret: string, header: string | null): boolean {
  if (!secret || !header) return false;
  const a = Buffer.from(secret);
  const b = Buffer.from(header);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The words of a Telegram message: a leading /ask or the bot's own @username removed. */
export function telegramText(text: string, botUsername?: string): string {
  let t = text.replace(/^\/(ask|start)(@\w+)?\b/i, "");
  if (botUsername) t = t.replace(new RegExp(`@${botUsername.replace(/[^\w]/g, "")}\\b`, "gi"), "");
  return t.replace(/\s+/g, " ").trim();
}

export function telegramApprovalMarkup(a: ApprovalCard) {
  return {
    inline_keyboard: [
      [
        { text: "Approve", callback_data: `iz:a:${a.id}` },
        { text: "Reject", callback_data: `iz:r:${a.id}` },
      ],
    ],
  };
}

/** Telegram button data back to a decision (callback_data is at most 64 bytes; ours are 41). */
export function telegramDecision(data: string | undefined): { decision: "approve" | "reject"; id: string } | null {
  const m = /^iz:([ar]):([0-9a-f-]{36})$/i.exec(data ?? "");
  return m ? { decision: m[1] === "a" ? "approve" : "reject", id: m[2]! } : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Identities: who someone in a chat app is in Inferazo

export interface ChatMember {
  userId: string;
  email: string;
  name: string;
  admin: boolean;
}

/** The workspace member a chat app's user is linked to, while they are still a member; null when unknown. */
export async function chatMember(
  tx: Tx,
  tenantId: string,
  connectionId: string,
  externalUser: string,
): Promise<ChatMember | null> {
  if (!externalUser) return null;
  const [r] = await tx
    .select({ userId: chatIdentities.userId, role: member.role, email: user.email, name: user.name })
    .from(chatIdentities)
    .innerJoin(
      member,
      and(eq(member.organizationId, chatIdentities.tenantId), eq(member.userId, chatIdentities.userId)),
    )
    .innerJoin(user, eq(user.id, chatIdentities.userId))
    .where(
      and(
        eq(chatIdentities.tenantId, tenantId),
        eq(chatIdentities.connectionId, connectionId),
        eq(chatIdentities.externalUser, externalUser),
      ),
    );
  if (!r) return null;
  return { userId: r.userId, email: r.email, name: r.name || r.email, admin: r.role === "owner" || r.role === "admin" };
}

/** Actions only an admin approves, wherever they are decided (the web app's rule for routines and skills). */
const ADMIN_ONLY = new Set([ROUTINES_TOOLS[1]!.name, SKILLS_SAVE]);

/**
 * Whether this chat user may decide this approval: linked to an admin; or linked to the member who asked the bot
 * (not a new routine or skill); or on the connection's list of approvers (set by an admin before identities existed).
 */
export function mayDecide(
  who: ChatMember | null,
  externalUser: string,
  conf: ChatConfig,
  a: { tool: string; runCreatedBy: string | null },
): boolean {
  if (who?.admin) return true;
  if (who && a.runCreatedBy === who.userId && !ADMIN_ONLY.has(a.tool)) return true;
  return conf.approvers.includes(externalUser);
}

export const LINK_CODE_MINUTES = 15;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * A one-time "link your account" address for someone the connection does not know (sent to them privately). Opening
 * it while signed in to Inferazo shows a 6-digit number, which they send back to the bot from the same chat account:
 * that proves both sides, so a link passed on to someone else does nothing.
 */
export async function newLinkCode(
  tx: Tx,
  tenantId: string,
  connectionId: string,
  externalUser: string,
  externalLabel: string,
): Promise<string> {
  const code = randomBytes(24).toString("base64url");
  await tx.insert(chatLinkCodes).values({
    tenantId,
    codeHash: sha256(code),
    connectionId,
    externalUser,
    externalLabel: externalLabel.slice(0, 120),
    expiresAt: new Date(Date.now() + LINK_CODE_MINUTES * 60_000),
  });
  return code;
}

export const linkCodeAddress = (appUrl: string, connectionId: string, code: string) =>
  `${appUrl.replace(/\/+$/, "")}/chat-link/${encodeURIComponent(connectionId)}/${encodeURIComponent(code)}`;

/** Inferazo side: the signed-in member opens the link; returns the number to send back (or null if not valid). */
export async function openLinkCode(
  tx: Tx,
  tenantId: string,
  connectionId: string,
  code: string,
  userId: string,
): Promise<{ pin: string; externalLabel: string } | null> {
  const [row] = await tx
    .select()
    .from(chatLinkCodes)
    .where(
      and(
        eq(chatLinkCodes.tenantId, tenantId),
        eq(chatLinkCodes.codeHash, sha256(code)),
        eq(chatLinkCodes.connectionId, connectionId),
        gt(chatLinkCodes.expiresAt, new Date()),
      ),
    );
  if (!row) return null;
  if (row.userId && row.userId !== userId) return null; // already opened by someone else: dead
  const pin = String(randomInt(0, 1_000_000)).padStart(6, "0");
  await tx
    .update(chatLinkCodes)
    .set({ userId, pinHash: sha256(`${row.codeHash}:${pin}`), pinTries: 0 })
    .where(and(eq(chatLinkCodes.tenantId, tenantId), eq(chatLinkCodes.codeHash, row.codeHash)));
  return { pin, externalLabel: row.externalLabel };
}

/**
 * Chat side: a 6-digit number from someone the connection does not know. Matches a link they asked for that a member
 * opened: they become that member here. Five wrong numbers end the link. Returns the member's user id, or null.
 */
export async function redeemLinkPin(
  tx: Tx,
  tenantId: string,
  connectionId: string,
  externalUser: string,
  text: string,
): Promise<string | null> {
  const pin = text.trim();
  if (!/^\d{6}$/.test(pin)) return null;
  const rows = await tx
    .select()
    .from(chatLinkCodes)
    .where(
      and(
        eq(chatLinkCodes.tenantId, tenantId),
        eq(chatLinkCodes.connectionId, connectionId),
        eq(chatLinkCodes.externalUser, externalUser),
        gt(chatLinkCodes.expiresAt, new Date()),
      ),
    );
  for (const r of rows) {
    if (!r.userId || !r.pinHash) continue;
    if (r.pinHash !== sha256(`${r.codeHash}:${pin}`)) {
      const tries = (r.pinTries ?? 0) + 1;
      await tx
        .update(chatLinkCodes)
        .set(tries >= 5 ? { expiresAt: new Date(0), pinTries: tries } : { pinTries: tries })
        .where(and(eq(chatLinkCodes.tenantId, tenantId), eq(chatLinkCodes.codeHash, r.codeHash)));
      continue;
    }
    await tx
      .insert(chatIdentities)
      .values({
        id: crypto.randomUUID(),
        tenantId,
        connectionId,
        externalUser,
        externalLabel: r.externalLabel,
        userId: r.userId,
        source: "self",
        createdBy: r.userId,
      })
      .onConflictDoUpdate({
        target: [chatIdentities.tenantId, chatIdentities.connectionId, chatIdentities.externalUser],
        set: { userId: r.userId, source: "self", externalLabel: r.externalLabel, createdBy: r.userId },
      });
    await tx
      .delete(chatLinkCodes)
      .where(
        and(
          eq(chatLinkCodes.tenantId, tenantId),
          eq(chatLinkCodes.connectionId, connectionId),
          eq(chatLinkCodes.externalUser, externalUser),
        ),
      );
    return r.userId;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Answers back to the thread

export interface ChatTarget {
  connection: { id: string; tenantId: string; provider: ChatProvider; config: ChatConfig; secretEnc: string | null };
  thread: Record<string, string>;
}
export interface ChatSender {
  text(t: ChatTarget, text: string): Promise<void>;
  approval(t: ChatTarget, a: ApprovalCard): Promise<void>;
  /** Words for one person only: Slack shows them to that person alone in a channel; elsewhere a reply (DMs only). */
  notice?(t: ChatTarget, user: string, text: string): Promise<void>;
}

const LIMIT = 12_000;

/**
 * After a run started from Teams or Slack: its answer (or the approvals it waits for, as buttons) goes back to the
 * thread it came from. Called by the worker after every run and resume; does nothing for other runs.
 */
export async function afterChatRun(db: Db, tenantId: string, runId: string, sender: ChatSender | undefined) {
  if (!sender) return;
  const plan = await withTenant(db, tenantId, async (tx) => {
    const [row] = await tx
      .select({ ev: chatEvents, run: botRuns, conn: chatConnections, bot: bots })
      .from(chatEvents)
      .innerJoin(botRuns, and(eq(botRuns.tenantId, chatEvents.tenantId), eq(botRuns.id, chatEvents.runId)))
      .innerJoin(
        chatConnections,
        and(eq(chatConnections.tenantId, chatEvents.tenantId), eq(chatConnections.id, chatEvents.connectionId)),
      )
      .innerJoin(bots, and(eq(bots.tenantId, botRuns.tenantId), eq(bots.id, botRuns.botId)))
      .where(
        and(
          eq(chatEvents.tenantId, tenantId),
          eq(chatEvents.runId, runId),
          inArray(chatEvents.status, ["started", "waiting_approval"]),
        ),
      );
    if (!row) return null;
    const thread = { ...row.ev.thread };
    if (row.conn.provider === "whatsapp") {
      // The window runs from the person's latest message to this number, not only the one that started this run.
      const [last] = await tx
        .select({ at: sql<string>`max(${chatEvents.createdAt})` })
        .from(chatEvents)
        .where(
          and(
            eq(chatEvents.tenantId, tenantId),
            eq(chatEvents.connectionId, row.conn.id),
            eq(chatEvents.externalUser, row.ev.externalUser),
          ),
        );
      if (last?.at) thread.lastInbound = String(new Date(last.at).getTime());
    }
    const target: ChatTarget = {
      connection: { ...row.conn, provider: row.conn.provider as ChatProvider, config: chatConfig(row.conn.config) },
      thread,
    };
    if (row.run.status === "waiting_approval") {
      const pending = await tx
        .select()
        .from(botApprovals)
        .where(
          and(eq(botApprovals.tenantId, tenantId), eq(botApprovals.runId, runId), eq(botApprovals.status, "pending")),
        );
      const fresh = pending.filter((a) => !row.ev.carded.includes(a.id));
      await tx
        .update(chatEvents)
        .set({ status: "waiting_approval", carded: [...row.ev.carded, ...fresh.map((a) => a.id)] })
        .where(and(eq(chatEvents.tenantId, tenantId), eq(chatEvents.id, row.ev.id)));
      // Buttons only for someone who may decide; everyone else is told where it is decided.
      const conf = target.connection.config;
      const who = await chatMember(tx, tenantId, row.conn.id, row.ev.externalUser);
      return {
        target,
        cards: fresh.map((a) => ({
          id: a.id,
          botName: row.bot.name,
          tool: a.tool,
          summary: (a.summary ?? `${a.tool} (${a.effect})`).slice(0, 2000),
          canPress: mayDecide(who, row.ev.externalUser, conf, { tool: a.tool, runCreatedBy: row.run.createdBy }),
          asker: row.ev.externalUser,
          forMember: who !== null,
        })),
        text: null as string | null,
      };
    }
    if (!["done", "failed", "stopped", "expired"].includes(row.run.status)) return null;
    const ok = row.run.status === "done";
    if (row.conn.provider === "github") {
      // GitHub gets only what the bot posted with its github_app tools (each through the approval rules).
      await tx
        .update(chatEvents)
        .set({ status: ok ? "answered" : "failed", reason: ok ? null : row.run.status })
        .where(and(eq(chatEvents.tenantId, tenantId), eq(chatEvents.id, row.ev.id)));
      return null;
    }
    await tx
      .update(chatEvents)
      .set({ status: ok ? "answered" : "failed", reason: ok ? null : row.run.status })
      .where(and(eq(chatEvents.tenantId, tenantId), eq(chatEvents.id, row.ev.id)));
    const text = ok
      ? row.run.result?.trim() || `${row.bot.name} finished without an answer.`
      : row.run.status === "failed"
        ? `${row.bot.name} could not finish this.`
        : row.run.status === "expired"
          ? "An approval expired; the action was not carried out."
          : `${row.bot.name} was stopped.`;
    return { target, cards: [] as ApprovalCard[], text: text.slice(0, LIMIT) };
  });
  if (!plan) return;
  try {
    for (const c of plan.cards) await sender.approval(plan.target, c);
    if (plan.text) await sender.text(plan.target, plan.text);
  } catch (e) {
    // Shown on the channels page (Recent messages), e.g. WhatsApp's 24-hour window without a template.
    await withTenant(db, tenantId, (tx) =>
      tx
        .update(chatEvents)
        .set({ reason: `Not delivered: ${(e as Error).message}`.slice(0, 300) })
        .where(and(eq(chatEvents.tenantId, tenantId), eq(chatEvents.runId, runId))),
    );
    throw e;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Sending over HTTP (used by the worker for answers and by the web app for button feedback)

export interface HttpChatOptions {
  key: Buffer;
  fetch?: typeof fetch;
  /** https://slack.com/api unless set (tests). */
  slackApi?: string;
  /** Microsoft's token endpoint unless set (tests); {tenant} is replaced. */
  botFrameworkTokenUrl?: string;
  /** Extra hosts Teams service URLs may point at (tests only). */
  serviceHosts?: string[];
  /** https://graph.facebook.com/v21.0 unless set (tests). */
  whatsappApi?: string;
  /** https://api.telegram.org unless set (tests). */
  telegramApi?: string;
  /** The web app's address, for "decide it in Inferazo" links. */
  appUrl?: string;
}

export const WHATSAPP_API = "https://graph.facebook.com/v21.0";
export const TELEGRAM_API = "https://api.telegram.org";

/** Calls one Telegram Bot API method; throws with Telegram's own description when it says no. */
export async function telegramCall<T = unknown>(
  api: string,
  token: string,
  method: string,
  body: Record<string, unknown>,
  f: typeof fetch = fetch,
  timeoutMs = 15_000,
): Promise<T> {
  const r = await f(`${api.replace(/\/+$/, "")}/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const j = (await r.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string };
  if (!j.ok) throw new Error(`Telegram refused ${method}: ${j.description ?? r.status}`);
  return j.result as T;
}

export function httpChatSender(o: HttpChatOptions): ChatSender {
  const f = o.fetch ?? fetch;
  const slackApi = (o.slackApi || "https://slack.com/api").replace(/\/+$/, "");
  const tokens = new Map<string, { token: string; until: number }>();

  async function slack(t: ChatTarget, body: Record<string, unknown>, method = "chat.postMessage") {
    const s = chatSecrets<SlackSecrets>(o.key, t.connection.tenantId, t.connection.id, t.connection.secretEnc);
    if (!s?.botToken) throw new Error("Slack is not set up (no bot token)");
    const r = await f(`${slackApi}/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${s.botToken}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        channel: t.thread.channel,
        ...(t.thread.threadTs ? { thread_ts: t.thread.threadTs } : {}),
        unfurl_links: false,
        ...body,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (!j.ok) throw new Error(`Slack refused the message: ${j.error ?? r.status}`);
  }

  async function teamsToken(t: ChatTarget): Promise<string> {
    const c = t.connection;
    const hit = tokens.get(c.id);
    if (hit && hit.until > Date.now()) return hit.token;
    const s = chatSecrets<TeamsSecrets>(o.key, c.tenantId, c.id, c.secretEnc);
    if (!s?.appPassword || !c.config.appId) throw new Error("Teams is not set up (no app id or password)");
    const url = (o.botFrameworkTokenUrl || "https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token").replace(
      "{tenant}",
      encodeURIComponent(c.config.msTenantId || "botframework.com"),
    );
    const r = await f(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: c.config.appId,
        client_secret: s.appPassword,
        scope: "https://api.botframework.com/.default",
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const j = (await r.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
    if (!j.access_token) throw new Error(`Microsoft refused the bot's sign-in (${r.status})`);
    tokens.set(c.id, { token: j.access_token, until: Date.now() + Math.max(60, (j.expires_in ?? 3600) - 300) * 1000 });
    return j.access_token;
  }

  async function teams(t: ChatTarget, activity: Record<string, unknown>) {
    const { serviceUrl, conversationId, activityId } = t.thread;
    if (!serviceUrl || !conversationId || !teamsServiceUrlAllowed(serviceUrl, o.serviceHosts))
      throw new Error("Teams service URL not allowed");
    const base = serviceUrl.replace(/\/+$/, "");
    const path = `/v3/conversations/${encodeURIComponent(conversationId)}/activities${
      activityId ? `/${encodeURIComponent(activityId)}` : ""
    }`;
    const r = await f(base + path, {
      method: "POST",
      headers: { authorization: `Bearer ${await teamsToken(t)}`, "content-type": "application/json" },
      body: JSON.stringify({ type: "message", ...(activityId ? { replyToId: activityId } : {}), ...activity }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) throw new Error(`Teams refused the message (${r.status})`);
  }

  const waApi = (o.whatsappApi || WHATSAPP_API).replace(/\/+$/, "");
  async function whatsapp(t: ChatTarget, body: Record<string, unknown>) {
    const c = t.connection;
    const s = chatSecrets<WhatsAppSecrets>(o.key, c.tenantId, c.id, c.secretEnc);
    if (!s?.accessToken || !c.config.phoneNumberId) throw new Error("WhatsApp is not set up (no token or number id)");
    const r = await f(`${waApi}/${encodeURIComponent(c.config.phoneNumberId)}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${s.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) {
      const j = (await r.json().catch(() => ({}))) as { error?: { message?: string } };
      throw new Error(`WhatsApp refused the message: ${j.error?.message ?? r.status}`);
    }
  }
  /** Outside the 24-hour window: the admin's template with the words as its one variable, or nothing. */
  async function whatsappTemplate(t: ChatTarget, words: string) {
    const conf = t.connection.config;
    if (!conf.templateName)
      throw new Error("outside WhatsApp's 24-hour window and no template message is set; the person must write first");
    await whatsapp(t, {
      messaging_product: "whatsapp",
      to: t.thread.to,
      type: "template",
      template: {
        name: conf.templateName,
        language: { code: conf.templateLang || "en_US" },
        components: [{ type: "body", parameters: [{ type: "text", text: words.replace(/\s+/g, " ").slice(0, 1000) }] }],
      },
    });
  }

  const tgApi = (o.telegramApi || TELEGRAM_API).replace(/\/+$/, "");
  async function telegram(t: ChatTarget, body: Record<string, unknown>) {
    const c = t.connection;
    const s = chatSecrets<TelegramSecrets>(o.key, c.tenantId, c.id, c.secretEnc);
    if (!s?.botToken) throw new Error("Telegram is not set up (no bot token)");
    const reply = t.thread.messageId
      ? { reply_parameters: { message_id: Number(t.thread.messageId), allow_sending_without_reply: true } }
      : {};
    await telegramCall(tgApi, s.botToken, "sendMessage", { chat_id: t.thread.chatId, ...reply, ...body }, f);
  }

  const sender: ChatSender = {
    async notice(t, user, text) {
      if (t.connection.provider === "slack" && t.thread.dm !== "1")
        await slack(t, { user, text }, "chat.postEphemeral");
      else await sender.text(t, text);
    },
    async text(t, text) {
      const p = t.connection.provider;
      if (p === "github") return; // answers reach GitHub only through the bot's github_app tools (approvals apply)
      if (p === "slack") await slack(t, { text });
      else if (p === "teams") await teams(t, { text, textFormat: "markdown" });
      else if (p === "whatsapp") {
        if (!whatsappWindowOpen(t.thread.lastInbound)) return whatsappTemplate(t, text);
        for (const part of splitText(text))
          await whatsapp(t, {
            messaging_product: "whatsapp",
            recipient_type: "individual",
            to: t.thread.to,
            type: "text",
            text: { body: part, preview_url: false },
          });
      } else for (const part of splitText(text)) await telegram(t, { text: part });
    },
    async approval(t, a) {
      const p = t.connection.provider;
      const words = `${a.botName} is waiting for approval: ${a.summary}`;
      // No buttons for someone who can't decide: where to decide instead (Inferazo for members, else the office).
      const link = a.forMember ? approvalsLink(o.appUrl) : "";
      const elsewhere = link ? `Decide it in Inferazo: ${link}` : "Someone at the office will decide it.";
      if (p === "github") return; // decided in Inferazo; nothing about approvals is posted on GitHub
      if (a.canPress === false) {
        if (p === "whatsapp" && !whatsappWindowOpen(t.thread.lastInbound))
          return whatsappTemplate(t, `${words}. ${elsewhere}`);
        return sender.text(t, `${words}\n${elsewhere}`);
      }
      if (p === "slack") {
        // In a channel everyone sees the thread: the buttons go to the asker alone (only they see that message).
        if (t.thread.dm !== "1" && a.asker) {
          await slack(t, { text: `${words}\n${link ? `Decide it in Inferazo: ${link}` : ""}`.trim() });
          await slack(t, { user: a.asker, text: words, blocks: slackApprovalBlocks(a) }, "chat.postEphemeral");
        } else await slack(t, { text: words, blocks: slackApprovalBlocks(a) });
      } else if (p === "teams") {
        // Teams can't show a card to one person in a channel: buttons in a direct chat only.
        if (t.thread.dm === "1" || a.canPress === undefined) await teams(t, { attachments: [teamsApprovalCard(a)] });
        else await teams(t, { text: `${words}\n\n${elsewhere}`, textFormat: "markdown" });
      } else if (p === "whatsapp") {
        if (!whatsappWindowOpen(t.thread.lastInbound))
          return whatsappTemplate(t, `${a.botName} is waiting for approval: ${a.summary}. Approve it in Inferazo.`);
        await whatsapp(t, whatsappApproval(t.thread.to ?? "", a));
      } else
        await telegram(t, {
          text: `${a.botName} is waiting for approval:\n${a.summary}`.slice(0, 4000),
          reply_markup: telegramApprovalMarkup(a),
        });
    },
  };
  return sender;
}
