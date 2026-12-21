import { computerTool } from "@inferazo/bots/computer-tool";
import { type ConnectorTools, dropBotPrincipal, effectOf, syncBotPrincipal } from "@inferazo/bots/connectors";
import {
  BotAccessError,
  BotInputError,
  CONTACTS_TOOLS,
  CREATE_CONNECTOR,
  CREATE_TOOLS,
  canSeeRoom,
  DOCS_TOOLS,
  ensureGeneralRoom,
  INBOX_TOOLS,
  type McpGateway,
  mayUseBot,
  modelOptions,
  ROUTINES_TOOLS,
  type Room,
  StubGateway,
  TASKS_TOOLS,
  type ToolDef,
  VAULT_TOOLS,
  WORKSPACE_TOOLS,
} from "@inferazo/bots/web";
import { loadConfig } from "@inferazo/core";
import {
  type BotAccess,
  bots,
  member,
  rooms,
  scimGroups,
  type Tx,
  tenantSettings,
  user,
  withTenant,
} from "@inferazo/db";
import { and, asc, eq } from "drizzle-orm";
import type { TenantContext } from "./context";
import { createRunsHere } from "./create/config";
import { connectorTools, gw } from "./gateway";
import { HttpError } from "./http";
import { db } from "./services";

const g = globalThis as unknown as { __izStub?: McpGateway };
const stubGateway = () => process.env.GATEWAY === "stub";

/** The tenant's connectors with the tools each offers (M3 gateway). */
async function connectorCatalog(tenantId: string): Promise<ConnectorTools> {
  const out: ConnectorTools = [];
  for (const c of await gw().store.listConnectors(tenantId)) {
    if (c.status !== "ready") continue;
    try {
      out.push({ connectorId: c.id, handle: c.handle, tools: await connectorTools(c) });
    } catch {}
  }
  return out;
}

/**
 * Tool catalog for the bot editor: the tenant's connectors' tools through the M3 gateway, named
 * "<connector handle>.<tool>". The worker calls them; the web app only lists them. GATEWAY=stub lists
 * the fake demo tools instead (tests, demos).
 */
/** Ask → Create's bot tools, when Create runs on this server (the worker serves them: CreateGateway). */
const createTools = () => (createRunsHere() ? CREATE_TOOLS : []);

export async function toolCatalog(tenantId: string): Promise<ToolDef[]> {
  // The built-in read-only workspace documents tool comes first; the worker serves it (WorkspaceDocsGateway).
  if (stubGateway()) {
    g.__izStub ??= new StubGateway();
    return [
      ...WORKSPACE_TOOLS,
      ...ROUTINES_TOOLS,
      ...DOCS_TOOLS,
      ...createTools(),
      ...TASKS_TOOLS,
      ...VAULT_TOOLS,
      ...CONTACTS_TOOLS,
      ...INBOX_TOOLS,
      ...(await g.__izStub.listTools(tenantId)),
    ];
  }
  return [
    ...WORKSPACE_TOOLS,
    ...ROUTINES_TOOLS,
    ...DOCS_TOOLS,
    ...createTools(),
    ...TASKS_TOOLS,
    ...VAULT_TOOLS,
    ...CONTACTS_TOOLS,
    // The bot's own inbox (bot-inbox.ts): reachable once an admin gives it an address (that adds the scope).
    ...INBOX_TOOLS,
    ...(await connectorCatalog(tenantId))
      .filter(
        (c) =>
          c.handle !== WORKSPACE_TOOLS[0]!.connector &&
          c.handle !== ROUTINES_TOOLS[0]!.connector &&
          c.handle !== DOCS_TOOLS[0]!.connector &&
          c.handle !== CREATE_CONNECTOR &&
          c.handle !== TASKS_TOOLS[0]!.connector &&
          c.handle !== VAULT_TOOLS[0]!.connector &&
          c.handle !== CONTACTS_TOOLS[0]!.connector &&
          c.handle !== INBOX_TOOLS[0]!.connector,
      )
      .flatMap((c) =>
        c.tools.map((t) => ({
          name: `${c.handle}.${t.name}`,
          connector: c.handle,
          description: t.description,
          inputSchema: t.inputSchema,
          effect: effectOf(t),
        })),
      ),
    // The computer tool: each computer offers <handle>.use (packages/bots/src/computer-tool.ts).
    ...(await gw().store.listConnectors(tenantId))
      .filter((c) => c.kind === "computer" && c.status === "ready")
      .map((c) => computerTool({ handle: c.handle, name: c.name })),
  ];
}

/** Mirror a saved bot into the gateway (principal + one scope per connector it may reach). */
export async function syncBot(
  tenantId: string,
  bot: Parameters<typeof syncBotPrincipal>[2],
  userId: string,
): Promise<void> {
  if (stubGateway()) return;
  await syncBotPrincipal(db(), tenantId, bot, await connectorCatalog(tenantId), userId);
}

export async function dropBot(tenantId: string, botId: string): Promise<void> {
  if (!stubGateway()) await dropBotPrincipal(db(), tenantId, botId);
}

export const isAdmin = (ctx: TenantContext) => ctx.role === "owner" || ctx.role === "admin";

export function botError(e: unknown): never {
  if (e instanceof BotInputError) throw new HttpError(400, e.message, "invalid");
  if (e instanceof BotAccessError) throw new HttpError(403, e.message, "bot_access");
  throw e;
}

/** Sharing: 403 unless this person may use the bot (everyone, or one of the selected people or groups; admins always). */
export async function assertMayUse(tx: Tx, ctx: TenantContext, bot: { name: string; access: BotAccess }) {
  if (!(await mayUseBot(tx, ctx.tenantId, bot, ctx.userId, ctx.role))) botError(new BotAccessError(bot.name));
}

/** The people and groups an admin can share a bot with. */
export async function sharingOptions(tx: Tx, tenantId: string) {
  const people = await tx
    .select({ id: user.id, email: user.email, name: user.name, role: member.role })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(eq(member.organizationId, tenantId))
    .orderBy(asc(user.email));
  const groups = await tx
    .select({ id: scimGroups.id, name: scimGroups.displayName })
    .from(scimGroups)
    .where(eq(scimGroups.tenantId, tenantId))
    .orderBy(asc(scimGroups.displayName));
  return { people, groups };
}

/** A bot may only be shared with this workspace's people and groups. */
export async function assertSharingTargets(tx: Tx, tenantId: string, access: BotAccess) {
  if (access.mode !== "selected") return;
  const { people, groups } = await sharingOptions(tx, tenantId);
  const badUser = (access.userIds ?? []).find((u) => !people.some((p) => p.id === u));
  const badGroup = (access.groupIds ?? []).find((g) => !groups.some((x) => x.id === g));
  if (badUser || badGroup)
    throw new HttpError(400, "Share a bot only with people and groups in this workspace", "invalid");
}

/** Whether owners and admins may open people's direct conversations with bots (off unless the owner turns it on). */
export async function adminsReadDms(tx: Tx, tenantId: string): Promise<boolean> {
  const [s] = await tx
    .select({ on: tenantSettings.adminsReadBotDms })
    .from(tenantSettings)
    .where(eq(tenantSettings.tenantId, tenantId));
  return s?.on === true;
}

/**
 * A room by slug that this person may see; "general" is created on first visit. A direct conversation with a bot is
 * its person's; an owner or admin sees it only when the workspace allows that (Bots → who may open conversations).
 */
export async function roomForUser(tx: Tx, ctx: TenantContext, slug: string): Promise<Room> {
  if (slug === "general") await ensureGeneralRoom(tx, ctx.tenantId, ctx.userId);
  const [r] = await tx
    .select()
    .from(rooms)
    .where(and(eq(rooms.tenantId, ctx.tenantId), eq(rooms.slug, slug)));
  const readDms =
    r?.kind === "dm" &&
    !!r.dmUserId &&
    r.dmUserId !== ctx.userId &&
    isAdmin(ctx) &&
    (await adminsReadDms(tx, ctx.tenantId));
  // A bot's shared conversation: everyone who may use the bot.
  let shared = false;
  if (r?.kind === "dm" && !r.dmUserId && r.dmBotId && !isAdmin(ctx)) {
    const [b] = await tx
      .select({ access: bots.access })
      .from(bots)
      .where(and(eq(bots.tenantId, ctx.tenantId), eq(bots.id, r.dmBotId)));
    shared = !!b && (await mayUseBot(tx, ctx.tenantId, b, ctx.userId, ctx.role));
  }
  if (!r || !canSeeRoom(r, ctx.userId, isAdmin(ctx), { adminsReadDms: readDms, mayUseBot: shared }))
    throw new HttpError(404, "Not found");
  return r;
}

export const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
export function assertId(id: string) {
  if (!SAFE_ID.test(id)) throw new HttpError(404, "Not found");
}

/** A bot's own checker must be a model the "bots" use may call (on-prem: cloud only if allowed for bots). */
export async function assertCheckerAllowed(tenantId: string, id: string | null) {
  if (!id) return;
  const ok = await withTenant(db(), tenantId, async (tx) =>
    (await modelOptions(tx, loadConfig(), tenantId, "bots")).some((o) => o.id === id),
  );
  if (!ok) throw new HttpError(400, "That checker model is not allowed for bots", "invalid");
}

/** Built-in tool servers whose tools are listed only at times (This computer: while someone's desktop app is open
 * with the switch on), so a bot may be given them before they show up. */
const SOMETIMES_LISTED = ["this_computer"];

/** Scopes may only name tool servers the gateway offers this tenant. */
export async function assertKnownScopes(tenantId: string, scopes: Record<string, unknown>) {
  const servers = new Set([...(await toolCatalog(tenantId)).map((t) => t.name.split(".")[0]), ...SOMETIMES_LISTED]);
  const bad = Object.keys(scopes).filter((k) => !servers.has(k));
  if (bad.length) throw new HttpError(400, `Unknown tools: ${bad.join(", ")}`, "invalid");
}
