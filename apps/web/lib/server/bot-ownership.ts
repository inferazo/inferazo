/**
 * Members' own bots (gap list #4, 18 Dec 2026) and the model picker's rules (#1).
 *
 * Who can make bots is a workspace setting (tenant_settings.bot_creators): everyone (the default for new workspaces, as
 * in Grok Bot, where every user makes personal bots) or admins only. Workspaces that existed before were set to admins
 * only by migration 0061: switching it on silently would let every member of an office that chose admin-made bots
 * start making them, so the safer choice keeps what they had until an admin changes it.
 *
 * Roles on a bot: its owner (bots.created_by), the people who can edit it (bots.editors), the people who can use it
 * (bots.access), and owners/admins of the workspace, who see and manage every bot. A member's new bot is private to
 * them (access: selected, only them). An owner and editors can change it; only the owner (or an admin) deletes it or
 * changes who can edit it. When a member makes or changes a bot, it can't be given more than the member has
 * themselves (memberCeiling): connected apps only as far as the member's own access to that app, no Vault unless
 * members may save their own logins, no bot email address (an admin gives that), approvals no weaker than the
 * workspace's floor (never "Never ask"), no coordinator role, limits no higher than the defaults, and only the models
 * the admin allowed members. Only what the member changes is checked, so an admin's wider grant on a member's bot
 * stays when the member renames it.
 */
import { accessAllows, accessSubject, DEFAULT_BOT_SCOPES, memberBotModels, modelOptions } from "@inferazo/bots/web";
import { loadConfig } from "@inferazo/core";
import { type BotAccess, bots, connectors, gatewayScopes, member, type Tx, tenantSettings, user } from "@inferazo/db";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { TenantContext } from "./context";
import { HttpError } from "./http";
import { loadVaultSwitches } from "./vault-switches";

export type BotCreators = "everyone" | "admins";
export type BotRole = "admin" | "owner" | "editor" | "user";
export interface BotEditors {
  userIds?: string[];
  groupIds?: string[];
}

export const isAdminCtx = (ctx: Pick<TenantContext, "role">) => ctx.role === "owner" || ctx.role === "admin";

export async function botCreators(tx: Tx, tenantId: string): Promise<BotCreators> {
  const [s] = await tx
    .select({ c: tenantSettings.botCreators })
    .from(tenantSettings)
    .where(eq(tenantSettings.tenantId, tenantId));
  return s?.c === "admins" ? "admins" : "everyone";
}

export async function canCreateBots(tx: Tx, ctx: TenantContext): Promise<boolean> {
  return isAdminCtx(ctx) || (await botCreators(tx, ctx.tenantId)) === "everyone";
}

/** This person's role on one bot (null: they may only use it as everyone does, or not at all). */
export function botRoleOf(
  bot: { createdBy: string; editors?: BotEditors | null },
  ctx: Pick<TenantContext, "userId" | "role">,
  groupIds: readonly string[] = [],
): Exclude<BotRole, "user"> | null {
  if (isAdminCtx(ctx)) return "admin";
  if (bot.createdBy === ctx.userId) return "owner";
  const e = bot.editors ?? {};
  if (e.userIds?.includes(ctx.userId) || (e.groupIds ?? []).some((g) => groupIds.includes(g))) return "editor";
  return null;
}

/** 403 unless this person may change the bot: an admin, its owner or one of its editors. */
export function assertCanEditBot(role: ReturnType<typeof botRoleOf>) {
  if (!role)
    throw new HttpError(403, "Only the bot's owner, the people who can edit it and admins can change it", "forbidden");
}

/** Whether this member owns or edits any bot (they may then list people to share with). */
export async function editsAnyBot(tx: Tx, ctx: TenantContext): Promise<boolean> {
  const [r] = await tx
    .select({ id: bots.id })
    .from(bots)
    .where(
      and(
        eq(bots.tenantId, ctx.tenantId),
        or(eq(bots.createdBy, ctx.userId), sql`${bots.editors}->'userIds' ? ${ctx.userId}`),
      ),
    )
    .limit(1);
  return !!r;
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;
/** Validate the editors list: ids only, at most 100 people and 100 groups. */
export function normaliseEditors(v: unknown): BotEditors {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object") throw new HttpError(400, "Who can edit it: a list of people and groups", "invalid");
  const o = v as Record<string, unknown>;
  const list = (x: unknown, what: string) => {
    if (x === undefined || x === null) return [];
    if (!Array.isArray(x) || x.length > 100 || x.some((i) => typeof i !== "string" || !ID.test(i)))
      throw new HttpError(400, `${what}: a list of ids`, "invalid");
    return [...new Set(x as string[])];
  };
  const userIds = list(o.userIds, "People who can edit");
  const groupIds = list(o.groupIds, "Groups who can edit");
  return { ...(userIds.length ? { userIds } : {}), ...(groupIds.length ? { groupIds } : {}) };
}

/**
 * Everyone who can edit a bot can use it, and so can its owner: with "Selected people", the editors and an owner who
 * is a member (owners and admins may use every bot anyway) are added to the list, because the bot_run_access trigger
 * and every route read only the list.
 */
export function withOwnerAndEditors(access: BotAccess, ownerId: string | null, editors: BotEditors): BotAccess {
  if (access.mode !== "selected") return access;
  return {
    mode: "selected",
    userIds: [...new Set([...(access.userIds ?? []), ...(ownerId ? [ownerId] : []), ...(editors.userIds ?? [])])],
    groupIds: [...new Set([...(access.groupIds ?? []), ...(editors.groupIds ?? [])])],
  };
}

/** Built-in tool groups a member may give their own bot, and the most each may have. */
const MEMBER_BUILTINS: Record<string, "read" | "read_write"> = {
  workspace: "read",
  docs: "read_write",
  tasks: "read_write",
  contacts: "read_write",
  // New routines a bot sets up already wait for an admin.
  routines: "read_write",
  create: "read_write",
  // The person's own desktop app; the person allows each file or command.
  this_computer: "read_write",
};
/** Member limits: the defaults a new bot gets (the admin can raise them on the bot). */
export const MEMBER_MAX = { sendCapPerDay: 20, maxMinutes: 10, maxToolCalls: 40 } as const;

const rank = (s: string | undefined) => (s === "read_write" ? 2 : s === "read" ? 1 : 0);

/** A member's own access to each connected app: their own scope, else the "every member" scope. */
async function memberAppAccess(tx: Tx, tenantId: string, userId: string): Promise<Map<string, "read" | "read_write">> {
  const rows = await tx
    .select({ handle: connectors.handle, principal: gatewayScopes.principal, access: gatewayScopes.access })
    .from(gatewayScopes)
    .innerJoin(
      connectors,
      and(eq(connectors.tenantId, gatewayScopes.tenantId), eq(connectors.id, gatewayScopes.connectorId)),
    )
    .where(and(eq(gatewayScopes.tenantId, tenantId), inArray(gatewayScopes.principal, ["users", `user:${userId}`])));
  const out = new Map<string, "read" | "read_write">();
  // A person's own row wins over the "every member" row (the gateway's pickScope does the same).
  for (const r of [...rows.filter((x) => x.principal === "users"), ...rows.filter((x) => x.principal !== "users")])
    out.set(r.handle, r.access === "read" ? "read" : "read_write");
  return out;
}

export interface BotFields {
  scopes: Record<string, "read" | "read_write">;
  approvalMode: string | null;
  coordinator?: boolean;
  sendCapPerDay: number;
  maxMinutes: number;
  maxToolCalls: number;
  model: string | null;
  modelSourceId: string | null;
  backupModel?: string | null;
  checkerModel?: string | null;
}

/** The model option ids this person may pick for a bot: every model allowed for bots, or the members' list. */
export async function pickableBotModels(tx: Tx, ctx: TenantContext, admin = isAdminCtx(ctx)) {
  const options = await modelOptions(tx, loadConfig(), ctx.tenantId, "bots");
  const members = admin ? null : await memberBotModels(tx, ctx.tenantId);
  return members === null ? options : options.filter((o) => members.includes(o.id));
}

const optId = (model: string | null, src: string | null) => (model ? `${src ?? "builtin"}::${model}` : null);

/**
 * The model fields of a bot or routine: each must be a model the bots use may call and, for a member, one the admin
 * allowed members. Unchanged values (from before) are not checked again.
 */
export async function assertBotModels(
  tx: Tx,
  ctx: TenantContext,
  next: { model?: string | null; backupModel?: string | null; checkerModel?: string | null },
  before: { model?: string | null; backupModel?: string | null; checkerModel?: string | null } = {},
  asAdmin = isAdminCtx(ctx),
) {
  const changed = (["model", "backupModel", "checkerModel"] as const).filter(
    (k) => next[k] !== undefined && next[k] !== null && next[k] !== before[k],
  );
  if (!changed.length) return;
  const ids = new Set((await pickableBotModels(tx, ctx, asAdmin)).map((o) => o.id));
  for (const k of changed)
    if (!ids.has(next[k] as string))
      throw new HttpError(
        400,
        asAdmin
          ? "That model is not allowed for bots. Allow it for Bots in Model sources first."
          : "That model is not one an admin allowed for members' bots.",
        "model_not_allowed",
      );
}

/** Refuse what a member may not give a bot (see the file comment). `before` is the bot as saved (null: a new bot). */
export async function assertMemberCeiling(tx: Tx, ctx: TenantContext, next: BotFields, before: BotFields | null) {
  if (isAdminCtx(ctx)) return;
  const refuse = (m: string) => {
    throw new HttpError(403, m, "member_limit");
  };
  const apps = await memberAppAccess(tx, ctx.tenantId, ctx.userId);
  const vaultOk = (await loadVaultSwitches(ctx.tenantId)).membersSaveLogins;
  for (const [k, v] of Object.entries(next.scopes)) {
    if (rank(v) <= rank(before?.scopes[k])) continue;
    const max =
      k === "vault" ? (vaultOk ? "read" : undefined) : k === "inbox" ? undefined : (MEMBER_BUILTINS[k] ?? apps.get(k));
    if (rank(v) > rank(max))
      refuse(
        max
          ? `You can give it at most read access to ${k}, the same as your own.`
          : k === "inbox"
            ? "Only an admin can give a bot its own email address."
            : k === "vault"
              ? "Saved logins are off for members' bots. An admin can allow members to save their own logins."
              : `You don't have access to ${k} yourself, so you can't give it to a bot. Ask an admin.`,
      );
  }
  if (next.approvalMode === "never" && before?.approvalMode !== "never")
    refuse("Only an admin can set a bot to never ask for approval.");
  if (next.coordinator && !before?.coordinator) refuse("Only an admin can make a bot a team coordinator.");
  for (const k of ["sendCapPerDay", "maxMinutes", "maxToolCalls"] as const)
    if (next[k] > MEMBER_MAX[k] && next[k] > (before?.[k] ?? 0))
      refuse(`Members' bots can have at most ${MEMBER_MAX[k]} for this limit. An admin can raise it.`);
  await assertBotModels(
    tx,
    ctx,
    { model: optId(next.model, next.modelSourceId), backupModel: next.backupModel, checkerModel: next.checkerModel },
    before
      ? {
          model: optId(before.model, before.modelSourceId),
          backupModel: before.backupModel,
          checkerModel: before.checkerModel,
        }
      : {},
    false,
  );
}

/** What a member's new bot reaches when the request doesn't say: the usual defaults, Vault only if members may. */
export async function memberDefaultScopes(tenantId: string): Promise<Record<string, "read" | "read_write">> {
  const { vault: _vault, ...rest } = DEFAULT_BOT_SCOPES;
  return (await loadVaultSwitches(tenantId)).membersSaveLogins ? { ...rest, vault: "read" } : rest;
}

/** Owners' names for the bots list ("Made by …"). */
export async function ownerNames(tx: Tx, tenantId: string, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await tx
    .select({ id: user.id, name: user.name, email: user.email })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(and(eq(member.organizationId, tenantId), inArray(member.userId, ids)));
  return new Map(rows.map((r) => [r.id, r.name || r.email]));
}

/** The bot, when this person may change it: 404 if they can't see it, 403 if they may only use it. */
export async function requireBotEditor(tx: Tx, ctx: TenantContext, botId: string) {
  const [bot] = await tx
    .select()
    .from(bots)
    .where(and(eq(bots.tenantId, ctx.tenantId), eq(bots.id, botId)));
  if (!bot) throw new HttpError(404, "Not found");
  const who = await accessSubject(tx, ctx.tenantId, ctx.userId, ctx.role);
  if (!accessAllows(bot.access, who)) throw new HttpError(404, "Not found");
  const role = botRoleOf(bot, ctx, who.groupIds);
  assertCanEditBot(role);
  return { bot, role };
}
