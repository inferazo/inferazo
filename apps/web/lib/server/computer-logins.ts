import { loadConfig } from "@inferazo/core";
import { bots, computerLogins, computerSessions, logActivity, vaultItems, withTenant } from "@inferazo/db";
import { DEMO_HOST } from "@inferazo/desk/demo-tasks";
import type { CallContext, DeskLogins } from "@inferazo/gateway";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  installKeyBytes,
  type LoginKind,
  loginBinding,
  openLogin,
  sealLogin,
  workspaceLoginKey,
} from "./computer-logins-crypto";
import { ADMIN_ROLES, type TenantContext } from "./context";
import { deskRunner } from "./desk";
import { assertFeature, entitlements } from "./entitlements";
import { HttpError } from "./http";
import {
  checkItemRef,
  fetchLogin,
  type PasswordSource,
  SOURCE_KINDS,
  SOURCE_NAMES,
  type SourceKind,
} from "./password-managers";
import { db } from "./services";
import { openLoginItem, sealLoginItem } from "./vault-login-crypto";
import { loadVaultSwitches } from "./vault-switches";

export { loginBinding, openLogin, sealLogin, workspaceLoginKey };

/**
 * Saved logins for agent computers (on-prem only; Inferazo Cloud refuses all of it with 403).
 *
 * One vault (18 Dec 2026): passwords and password-manager links are Logins in the vault (vault_items kind "login",
 * Settings → Vault → Logins), shared with the bots picked on the item; migration 0051 moved the old per-bot rows
 * there. This file still keeps saved browser sessions and the password-manager connections (computer_logins), and
 * answers the gateway's sign_in from the vault first, then from any row the migration could not move.
 *
 *   Saved sessions   An admin takes over the bot's computer, signs in to a site themselves (2-step codes too) and,
 *                    on Give back, ticks "keep this bot signed in": deskctl exports that site's cookies and the
 *                    open page's localStorage (Chromium DevTools, inside the desktop, as uid 65534), and we store
 *                    them encrypted, per bot and site. The bot's next session restores them before the task starts.
 *   Password vault   An admin saves a username + password (+ optional sign-in address) for a bot and site. The
 *                    bot's sign_in tool has the gateway look it up for the CALLING bot and hand it to deskctl over
 *                    the exec channel; deskctl types it with the recording paused and password fields masked in
 *                    every picture. It never reaches the model, the step log, the activity log or a server log.
 *
 *   Password managers  On-prem only: an admin connects the workspace's Bitwarden / Vaultwarden (personal API key +
 *                    master password) or a 1Password Connect server (token), and maps a bot's site to an item. At
 *                    sign_in the server fetches that item just in time (password-managers/), hands it to deskctl like
 *                    a vault password and keeps nothing: no cache, never in the model, step log, activity or logs.
 *
 * Encryption: AES-256-GCM under a per-workspace key derived (HKDF) from the install key (CONNECTOR_SECRET_KEY or
 * APP_SECRET) and the tenant id; the key is never stored. Additional data "<tenant>:<bot>:<site>:<kind>" binds a
 * blob to its row: copied to another bot, site or workspace it does not decrypt.
 *
 * Only sites on the computer's allow-list (or the demo portal) can have a saved login, and the desk egress proxy
 * passes cookies only for the hosts the bot driving that desktop has a saved login for (cookieHosts).
 */
const SESSION_DAYS = 30;

const saas = () => loadConfig().mode === "saas";
/** The workspace's login key, from the same install key as connector secrets (APP_SECRET as the app loads it). */
const loginKey = (tenantId: string) =>
  workspaceLoginKey(
    tenantId,
    installKeyBytes({ CONNECTOR_SECRET_KEY: process.env.CONNECTOR_SECRET_KEY, APP_SECRET: loadConfig().appSecret }),
  );

/** Saved logins: always on an install; on Inferazo Cloud when the plan includes them (paid plans, not the trial). */
export async function assertLoginsHere(tenantId: string) {
  const e = await entitlements(tenantId);
  if (e.mode !== "saas") return;
  if (!e.limits?.vault)
    throw new HttpError(
      403,
      "Saved logins come with the Personal, Pro and Team plans and with your own server. Upgrade at Settings → Plan & billing.",
      "logins_onprem_only",
    );
  assertFeature(e, "savedLogins", "Saved logins");
}

/** Bots may use saved logins in this workspace now (plan includes them and it is not read-only). */
export const loginsOn = async (tenantId: string) => !saas() || (await entitlements(tenantId)).savedLogins;

function requireAdmin(ctx: TenantContext) {
  if (!(ADMIN_ROLES as readonly string[]).includes(ctx.role))
    throw new HttpError(403, "Only workspace admins can do this", "forbidden");
}

// ---------------------------------------------------------------------------------------------------------------
// Encryption

// ---------------------------------------------------------------------------------------------------------------
// Rows

type Row = typeof computerLogins.$inferSelect;

export function normaliseSite(v: unknown): string {
  return String(v ?? "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/[/:?#].*$/, "")
    .replace(/\.$/, "");
}

export async function allowed(tenantId: string, site: string): Promise<boolean> {
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(site)) return false;
  if (site === DEMO_HOST) return true;
  const { siteOpenable } = await import("./computer-settings");
  return (await siteOpenable(tenantId))(site);
}

async function activity(
  tenantId: string,
  actor: { id: string | null; email: string | null },
  action: string,
  targetId: string,
  detail: Record<string, unknown>,
) {
  await withTenant(db(), tenantId, (tx) =>
    logActivity(tx, {
      tenantId,
      actorId: actor.id,
      actorEmail: actor.email,
      action,
      targetType: "computer_login",
      targetId,
      detail,
    }),
  );
}

async function rowsFor(tenantId: string, botId?: string): Promise<Row[]> {
  return withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(computerLogins)
      .where(
        botId
          ? and(eq(computerLogins.tenantId, tenantId), eq(computerLogins.botId, botId))
          : eq(computerLogins.tenantId, tenantId),
      ),
  );
}

const live = (r: Row) => !r.expiresAt || r.expiresAt.getTime() > Date.now();

async function botOf(tenantId: string, botId: string) {
  const [b] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select({ id: bots.id, name: bots.name })
      .from(bots)
      .where(and(eq(bots.tenantId, tenantId), eq(bots.id, botId))),
  );
  if (!b) throw new HttpError(404, "Bot not found");
  return b;
}

async function upsert(
  tenantId: string,
  v: Omit<typeof computerLogins.$inferInsert, "id" | "tenantId"> & { botId: string; site: string; kind: LoginKind },
) {
  await withTenant(db(), tenantId, (tx) =>
    tx
      .insert(computerLogins)
      .values({ id: crypto.randomUUID(), tenantId, ...v })
      .onConflictDoUpdate({
        target: [computerLogins.tenantId, computerLogins.botId, computerLogins.site, computerLogins.kind],
        set: {
          secretEnc: v.secretEnc,
          loginUrl: v.loginUrl ?? null,
          autoSubmit: v.autoSubmit ?? false,
          items: v.items ?? 0,
          savedBy: v.savedBy ?? null,
          createdAt: new Date(),
          expiresAt: v.expiresAt ?? null,
          lastUsedAt: null,
        },
      }),
  );
}

/** What the Computers tab lists: never a secret, never a username. */
export async function listLogins(ctx: TenantContext) {
  if (saas() && !(await entitlements(ctx.tenantId)).limits?.vault) return { available: false as const, logins: [] };
  const rows = await rowsFor(ctx.tenantId);
  const names = new Map(
    (
      await withTenant(db(), ctx.tenantId, (tx) =>
        tx.select({ id: bots.id, name: bots.name }).from(bots).where(eq(bots.tenantId, ctx.tenantId)),
      )
    ).map((b) => [b.id, b.name]),
  );
  // One row per vault login (an item shared with several bots names them all).
  const vaultRows = (await vaultLogins(ctx.tenantId)).map((v) => ({
    id: v.id,
    botId: v.botIds[0] ?? "",
    bot: v.botIds.map((b) => names.get(b) ?? "(removed bot)").join(", ") || "(no bot)",
    site: v.site ?? "",
    kind: (v.linked ? "vault_item" : "password") as LoginKind,
    savedBy: v.createdByEmail,
    savedAt: v.createdAt,
    expiresAt: null,
    expired: false,
    lastUsedAt: v.lastUsedAt,
    autoSubmit: v.autoSubmit,
    loginUrl: v.loginUrl,
    items: 0,
    source: v.linked ? linkedSourceName(ctx.tenantId, v) : null,
  }));
  return {
    available: true as const,
    logins: [
      ...vaultRows,
      ...rows
        .filter((r) => r.kind !== "vault_source")
        .sort((a, b) => a.site.localeCompare(b.site) || a.kind.localeCompare(b.kind))
        .map((r) => ({
          id: r.id,
          botId: r.botId,
          bot: names.get(r.botId) ?? "(removed bot)",
          site: r.site,
          kind: r.kind as LoginKind,
          savedBy: r.savedBy,
          savedAt: r.createdAt,
          expiresAt: r.expiresAt,
          expired: !live(r),
          lastUsedAt: r.lastUsedAt,
          autoSubmit: r.autoSubmit,
          loginUrl: r.loginUrl,
          items: r.items,
          source: r.kind === "vault_item" ? itemSource(ctx.tenantId, r) : null,
        })),
    ].sort((a, b) => a.site.localeCompare(b.site) || a.kind.localeCompare(b.kind)),
    sources: rows.filter((r) => r.kind === "vault_source").map((r) => sourceSummary(ctx.tenantId, r)),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Logins in the vault (vault_items kind "login")

type VaultRow = typeof vaultItems.$inferSelect;
const install = () =>
  installKeyBytes({ CONNECTOR_SECRET_KEY: process.env.CONNECTOR_SECRET_KEY, APP_SECRET: loadConfig().appSecret });

/** Every shared login in the vault (all spaces this request may see), oldest first. */
export async function vaultLogins(tenantId: string, site?: string): Promise<VaultRow[]> {
  return withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(vaultItems)
      .where(
        and(
          eq(vaultItems.tenantId, tenantId),
          eq(vaultItems.kind, "login"),
          isNull(vaultItems.ownerId),
          ...(site ? [eq(vaultItems.site, site)] : []),
        ),
      )
      .orderBy(vaultItems.createdAt),
  );
}

/** The shared vault login this bot signs in to the site with: one kept here before a password-manager link. */
async function sharedLoginFor(tenantId: string, botId: string, site: string): Promise<VaultRow | null> {
  const rows = (await vaultLogins(tenantId, site)).filter((r) => r.botIds.includes(botId));
  return rows.find((r) => !r.linked) ?? rows[0] ?? null;
}

/** Who started the bot's current computer task (in a chat: the person who asked), or null. */
export async function activeStarter(tenantId: string, botId: string): Promise<string | null> {
  const [s] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select({ startedBy: computerSessions.startedBy })
      .from(computerSessions)
      .where(
        and(
          eq(computerSessions.tenantId, tenantId),
          eq(computerSessions.botId, botId),
          inArray(computerSessions.status, ["starting", "running", "waiting_approval", "waiting_person", "paused"]),
        ),
      )
      .orderBy(desc(computerSessions.createdAt))
      .limit(1),
  );
  return s?.startedBy ?? null;
}

/**
 * A member's personal logins (vault_items kind login with owner_id = that member), saved from the chat's sign-in
 * card when the admin turned "Members can save their own logins" on. Used only in computer tasks that member
 * started, and only while the switch is on (off: kept, not used).
 */
async function personalLogins(tenantId: string, ownerId: string, site?: string): Promise<VaultRow[]> {
  return withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(vaultItems)
      .where(
        and(
          eq(vaultItems.tenantId, tenantId),
          eq(vaultItems.kind, "login"),
          eq(vaultItems.ownerId, ownerId),
          ...(site ? [eq(vaultItems.site, site)] : []),
        ),
      )
      .orderBy(vaultItems.createdAt),
  );
}

/** The personal logins the bot's current task may use: its starter's, when members may save their own. */
async function usablePersonal(tenantId: string, botId: string, site?: string): Promise<VaultRow[]> {
  const starter = await activeStarter(tenantId, botId);
  if (!starter) return [];
  if (!(await loadVaultSwitches(tenantId)).membersSaveLogins) return [];
  return personalLogins(tenantId, starter, site);
}

/** The vault login used for this bot and site now: the task starter's own login first, else the bot's shared one. */
async function vaultLoginFor(tenantId: string, botId: string, site: string): Promise<VaultRow | null> {
  return (await usablePersonal(tenantId, botId, site))[0] ?? (await sharedLoginFor(tenantId, botId, site));
}

/** A login saved from the chat's sign-in card by a member, for themselves (owner = them; replaced on a new save). */
export async function savePersonalLogin(
  ctx: TenantContext,
  site: string,
  value: { username: string; password: string },
): Promise<string> {
  const [cur] = await personalLogins(ctx.tenantId, ctx.userId, site);
  const id = cur?.id ?? crypto.randomUUID();
  const secretEnc = sealLoginItem(ctx.tenantId, id, value, install());
  await withTenant(db(), ctx.tenantId, (tx) =>
    cur
      ? tx
          .update(vaultItems)
          .set({ secretEnc, legacyBotId: null, updatedAt: new Date() })
          .where(and(eq(vaultItems.tenantId, ctx.tenantId), eq(vaultItems.id, id)))
      : tx.insert(vaultItems).values({
          id,
          tenantId: ctx.tenantId,
          kind: "login",
          name: site,
          secretEnc,
          fields: [],
          botIds: [],
          useIn: [],
          sites: [site],
          site,
          ownerId: ctx.userId,
          createdBy: ctx.userId,
          createdByEmail: ctx.email,
          source: "personal",
        }),
  );
  return id;
}

export function openVaultLogin(r: VaultRow): Record<string, string> {
  return openLoginItem(r, install());
}

/** The password manager a linked login reads from, by name (Bitwarden / Vaultwarden, 1Password), or null. */
export function linkedSourceName(_tenantId: string, r: VaultRow): string | null {
  if (r.linked && r.linked in SOURCE_NAMES) return SOURCE_NAMES[r.linked as SourceKind];
  try {
    const v = openVaultLogin(r);
    return v.source && v.source in SOURCE_NAMES ? SOURCE_NAMES[v.source as SourceKind] : null;
  } catch {
    return null;
  }
}

/** The username of a login kept here (shown to admins in the vault), or null (a linked login, or unreadable). */
export function vaultLoginAccount(r: VaultRow): string | null {
  if (r.linked) return null;
  try {
    return openVaultLogin(r).username || null;
  } catch {
    return null;
  }
}

/**
 * Saves a login in the vault: a username and password, or (source, item) for a password-manager link. Without `id`
 * the login this bot already has for the site (same kind) is updated, else a new one is made; with `id` that item.
 */
export async function saveVaultLogin(
  ctx: TenantContext,
  v: {
    id?: string;
    name?: string;
    botIds: string[];
    site: string;
    value: Record<string, string>;
    linked: SourceKind | null;
    loginUrl: string | null;
    autoSubmit: boolean;
    note?: string | null;
  },
): Promise<{ id: string; created: boolean }> {
  let row: VaultRow | null = null;
  if (v.id) {
    const id0 = v.id;
    [row = null] = await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .select()
        .from(vaultItems)
        .where(and(eq(vaultItems.tenantId, ctx.tenantId), eq(vaultItems.id, id0), eq(vaultItems.kind, "login"))),
    );
    if (!row) throw new HttpError(404, "Not found");
  } else if (v.botIds.length === 1) {
    row =
      (await vaultLogins(ctx.tenantId, v.site)).find(
        (r) => r.botIds.includes(v.botIds[0]!) && !!r.linked === !!v.linked,
      ) ?? null;
  }
  const id = row?.id ?? crypto.randomUUID();
  const secretEnc = sealLoginItem(ctx.tenantId, id, v.value, install());
  if (row) {
    const r0 = row;
    await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .update(vaultItems)
        .set({
          secretEnc,
          legacyBotId: null,
          linked: v.linked,
          site: v.site,
          sites: [v.site],
          loginUrl: v.loginUrl,
          autoSubmit: v.autoSubmit,
          botIds: v.id ? v.botIds : [...new Set([...r0.botIds, ...v.botIds])],
          ...(v.name ? { name: v.name } : {}),
          ...(v.note !== undefined ? { note: v.note } : {}),
          updatedAt: new Date(),
        })
        .where(and(eq(vaultItems.tenantId, ctx.tenantId), eq(vaultItems.id, r0.id))),
    );
    for (const b of v.botIds) await refreshEgress(ctx.tenantId, b).catch(() => {});
    return { id, created: false };
  }
  const names = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select({ name: vaultItems.name })
      .from(vaultItems)
      .where(and(eq(vaultItems.tenantId, ctx.tenantId), isNull(vaultItems.ownerId))),
  );
  const taken = new Set(names.map((n) => n.name.toLowerCase()));
  let name = v.name ?? v.site;
  if (taken.has(name.toLowerCase())) {
    if (v.name) throw new HttpError(409, `There is already a vault item called "${name}"`, "duplicate");
    const botName = v.botIds.length === 1 ? (await botOf(ctx.tenantId, v.botIds[0]!)).name : "";
    name = `${v.site}${botName ? ` (${botName}${v.linked ? ", password manager" : ""})` : v.linked ? " (password manager)" : ""}`;
    for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${v.site} (${i})`;
  }
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx.insert(vaultItems).values({
      id,
      tenantId: ctx.tenantId,
      kind: "login",
      name,
      note: v.note ?? null,
      secretEnc,
      fields: [],
      botIds: v.botIds,
      useIn: [],
      sites: [v.site],
      site: v.site,
      loginUrl: v.loginUrl,
      autoSubmit: v.autoSubmit,
      linked: v.linked,
      createdBy: ctx.userId,
      createdByEmail: ctx.email,
      source: v.linked ?? "manual",
    }),
  );
  for (const b of v.botIds) await refreshEgress(ctx.tenantId, b).catch(() => {});
  return { id, created: true };
}

/** A login's site and sign-in address from the admin form; throws a readable error. */
export async function loginSite(tenantId: string, rawSite: unknown, rawUrl: unknown) {
  const site = normaliseSite(rawSite);
  if (!(await allowed(tenantId, site)))
    throw new HttpError(400, "Only a site on the computer's allow-list can have a saved login", "site_not_allowed");
  let loginUrl: string | null = null;
  if (rawUrl) {
    const u = String(rawUrl).trim();
    if (!/^https?:\/\//.test(u) || normaliseSite(u) !== site)
      throw new HttpError(400, `The sign-in address must be on ${site}`);
    loginUrl = u.slice(0, 500);
  }
  return { site, loginUrl };
}

/** A password-manager reference checked against the connected manager (read once now; nothing of it is kept). */
export async function checkedSourceRef(tenantId: string, rawSource: unknown, rawItem: unknown) {
  const source = String(rawSource ?? "") as SourceKind;
  if (!SOURCE_KINDS.includes(source)) throw new HttpError(400, "Choose Bitwarden or 1Password");
  let item: string;
  try {
    item = checkItemRef(source, String(rawItem ?? ""));
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
  const src = await loadSource(tenantId, source);
  if (!src) throw new HttpError(400, `Connect ${SOURCE_NAMES[source]} first`, "no_source");
  try {
    await fetchLogin(src, item);
  } catch (e) {
    throw new HttpError(400, `${SOURCE_NAMES[source]}: ${(e as Error).message}`, "item_unreadable");
  }
  return { source, item };
}

/** Password vault: an admin saves a username and password for one bot and site. */
export async function savePassword(
  ctx: TenantContext,
  b: {
    botId?: unknown;
    site?: unknown;
    username?: unknown;
    password?: unknown;
    loginUrl?: unknown;
    autoSubmit?: unknown;
  },
) {
  requireAdmin(ctx);
  await assertLoginsHere(ctx.tenantId);
  const bot = await botOf(ctx.tenantId, String(b.botId ?? ""));
  const { site, loginUrl } = await loginSite(ctx.tenantId, b.site, b.loginUrl);
  const username = String(b.username ?? "").slice(0, 200);
  const password = String(b.password ?? "");
  if (!password || password.length > 500) throw new HttpError(400, "Give the password (up to 500 characters)");
  // A Login in the vault, shared with this bot (Settings → Vault → Logins).
  await saveVaultLogin(ctx, {
    botIds: [bot.id],
    site,
    value: { username, password },
    linked: null,
    loginUrl,
    autoSubmit: b.autoSubmit === true,
  });
  await activity(ctx.tenantId, { id: ctx.userId, email: ctx.email }, "computer.password_saved", bot.id, {
    bot: bot.name,
    site,
    signInWithoutAsking: b.autoSubmit === true,
  });
  return { ok: true, site };
}

/** Removes a saved session or password (the encrypted blob goes with the row). */
export async function removeLogin(ctx: TenantContext, id: string) {
  requireAdmin(ctx);
  // Removing is always allowed (also after a downgrade): people may delete what was saved.
  const [r] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .delete(computerLogins)
      .where(and(eq(computerLogins.tenantId, ctx.tenantId), eq(computerLogins.id, id)))
      .returning(),
  );
  if (!r) {
    // A Login in the vault (the old Computers list shows those too): the whole item goes.
    const [v] = await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .delete(vaultItems)
        .where(and(eq(vaultItems.tenantId, ctx.tenantId), eq(vaultItems.id, id), eq(vaultItems.kind, "login")))
        .returning(),
    );
    if (!v) throw new HttpError(404, "Not found");
    await activity(ctx.tenantId, { id: ctx.userId, email: ctx.email }, "computer.password_removed", id, {
      site: v.site,
    });
    for (const b of v.botIds) await refreshEgress(ctx.tenantId, b).catch(() => {});
    return { ok: true };
  }
  await activity(
    ctx.tenantId,
    { id: ctx.userId, email: ctx.email },
    r.kind === "password" || r.kind === "vault_item"
      ? "computer.password_removed"
      : r.kind === "vault_source"
        ? "computer.password_source_removed"
        : "computer.login_removed",
    r.botId || r.site,
    { site: r.site },
  );
  await refreshEgress(ctx.tenantId, r.botId).catch(() => {});
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------------------------
// Sessions: save on Give back, restore before a task

interface SavedSession {
  cookies: { name: string; value: string; domain: string; path?: string; expires?: number }[];
  local: Record<string, Record<string, string>>;
}

/** Give back with "keep signed in": export the site's cookies + storage from the running desktop and store them. */
export async function saveSessionFromDesk(
  ctx: TenantContext,
  s: { botId: string; containerId: string | null },
  rawSite: unknown,
) {
  requireAdmin(ctx);
  await assertLoginsHere(ctx.tenantId);
  const site = normaliseSite(rawSite);
  if (!(await allowed(ctx.tenantId, site)))
    throw new HttpError(400, "Only a site on the computer's allow-list can have a saved login", "site_not_allowed");
  if (!s.containerId) throw new HttpError(409, "The computer is not running", "not_running");
  const bot = await botOf(ctx.tenantId, s.botId);
  const r = await (await deskRunner().session(s.containerId)).call("export_session", { site });
  const data = (r.meta ?? {}) as Partial<SavedSession>;
  const cookies = Array.isArray(data.cookies) ? data.cookies : [];
  const local = data.local && typeof data.local === "object" ? data.local : {};
  if (!cookies.length && !Object.keys(local).length)
    throw new HttpError(409, `Nothing to save: the computer is not signed in to ${site}`, "nothing_to_save");
  const now = Date.now() / 1000;
  const ends = cookies.map((c) => Number(c.expires ?? 0)).filter((e) => e > now);
  const cap = Date.now() + SESSION_DAYS * 86400_000;
  const expiresAt = new Date(Math.min(cap, ends.length ? Math.min(...ends) * 1000 : cap));
  const items = cookies.length + Object.values(local).reduce((n, o) => n + Object.keys(o).length, 0);
  await upsert(ctx.tenantId, {
    botId: bot.id,
    site,
    kind: "session",
    secretEnc: sealLogin(
      { cookies, local } satisfies SavedSession,
      loginKey(ctx.tenantId),
      loginBinding(ctx.tenantId, bot.id, site, "session"),
    ),
    items,
    savedBy: ctx.email,
    expiresAt,
  });
  await activity(ctx.tenantId, { id: ctx.userId, email: ctx.email }, "computer.login_saved", bot.id, {
    bot: bot.name,
    site,
    items,
    expires: expiresAt.toISOString(),
  });
  return { site, items, expiresAt };
}

/** Before a task: put this bot's live saved sessions back into its fresh desktop. Returns the sites restored. */
export async function restoreSessions(
  tenantId: string,
  bot: { id: string; name: string },
  containerId: string,
  home: string,
): Promise<string[]> {
  if (!(await loginsOn(tenantId))) return [];
  const rows = (await rowsFor(tenantId, bot.id)).filter((r) => r.kind === "session" && live(r));
  const ok: string[] = [];
  const cookies: SavedSession["cookies"] = [];
  const local: SavedSession["local"] = {};
  const key = loginKey(tenantId);
  for (const r of rows) {
    if (!(await allowed(tenantId, r.site))) continue; // taken off the allow-list since: not restored
    try {
      const v = openLogin<SavedSession>(r.secretEnc, key, loginBinding(tenantId, bot.id, r.site, "session"));
      cookies.push(...(v.cookies ?? []));
      Object.assign(local, v.local ?? {});
      ok.push(r.site);
    } catch {
      // a blob that does not open under this row's binding is never used
    }
  }
  if (!ok.length) return [];
  await (await deskRunner().session(containerId)).call("restore_session", { cookies, local, home });
  await withTenant(db(), tenantId, async (tx) => {
    for (const r of rows.filter((x) => ok.includes(x.site)))
      await tx
        .update(computerLogins)
        .set({ lastUsedAt: new Date() })
        .where(and(eq(computerLogins.tenantId, tenantId), eq(computerLogins.id, r.id)));
  });
  for (const site of ok)
    await activity(tenantId, { id: null, email: bot.name }, "computer.login_restored", bot.id, { bot: bot.name, site });
  return ok;
}

/** Hosts whose cookies the egress proxy passes for this bot's desktop: live saved sessions and saved passwords. */
export async function cookieHosts(tenantId: string, botId: string): Promise<string[]> {
  if (!(await loginsOn(tenantId))) return [];
  return [
    ...new Set([
      ...(await rowsFor(tenantId, botId)).filter((r) => live(r) && r.kind !== "vault_source").map((r) => r.site),
      ...(await vaultLogins(tenantId)).filter((r) => r.botIds.includes(botId) && r.site).map((r) => r.site!),
      ...(await usablePersonal(tenantId, botId)).filter((r) => r.site).map((r) => r.site!),
    ]),
  ];
}

export async function passwordSites(tenantId: string, botId: string): Promise<string[]> {
  if (!(await loginsOn(tenantId))) return [];
  return [
    ...new Set([
      ...(await rowsFor(tenantId, botId))
        .filter((r) => r.kind === "password" || r.kind === "vault_item")
        .map((r) => r.site),
      ...(await vaultLogins(tenantId)).filter((r) => r.botIds.includes(botId) && r.site).map((r) => r.site!),
      ...(await usablePersonal(tenantId, botId)).filter((r) => r.site).map((r) => r.site!),
    ]),
  ];
}

/** Tells the egress proxy the bot's login hosts again (after a save or a removal during a running session). */
export async function refreshEgress(tenantId: string, botId: string) {
  const { refreshDeskEgress } = await import("./computer-sessions");
  await refreshDeskEgress(tenantId, botId);
}

// ---------------------------------------------------------------------------------------------------------------
// The gateway's side (packages/gateway/src/connectors/desktop.ts DeskLogins)

export const deskLogins: DeskLogins = {
  async saved(ctx: CallContext, rawSite: string) {
    if (ctx.principal.kind !== "bot" || !(await loginsOn(ctx.tenantId))) return null;
    const site = normaliseSite(rawSite);
    if (!(await allowed(ctx.tenantId, site))) return null;
    const may = (await loadVaultSwitches(ctx.tenantId)).botsSignInWithoutAsking;
    const v = await vaultLoginFor(ctx.tenantId, ctx.principal.id, site);
    if (v) return { autoSubmit: may && v.autoSubmit };
    const rows = (await rowsFor(ctx.tenantId, ctx.principal.id)).filter(
      (r) => r.site === site && (r.kind === "password" || r.kind === "vault_item"),
    );
    const r = rows.find((x) => x.kind === "password") ?? rows[0];
    return r ? { autoSubmit: may && r.autoSubmit } : null;
  },
  async credentials(ctx: CallContext, rawSite: string) {
    const c = await credentialsFor(ctx, rawSite);
    if (!c || (await loadVaultSwitches(ctx.tenantId)).botsSignInWithoutAsking) return c;
    return { ...c, autoSubmit: false };
  },
  async used(ctx: CallContext, rawSite: string, outcome: string) {
    return usedFor(ctx, rawSite, outcome);
  },
};

async function credentialsFor(ctx: CallContext, rawSite: string) {
  {
    if (ctx.principal.kind !== "bot" || !(await loginsOn(ctx.tenantId))) return null;
    const site = normaliseSite(rawSite);
    const botId = ctx.principal.id;
    if (!(await allowed(ctx.tenantId, site))) return null;
    const vl = await vaultLoginFor(ctx.tenantId, botId, site);
    if (vl) {
      let val: Record<string, string>;
      try {
        val = openVaultLogin(vl);
      } catch {
        return null;
      }
      if (!val.item) return { username: val.username ?? "", password: val.password ?? "", autoSubmit: vl.autoSubmit };
      // a password manager: fetched now, for this fill only (thrown errors are fixed sentences, never a value)
      const kind = val.source as SourceKind;
      const src = await loadSource(ctx.tenantId, kind);
      if (!src) throw new Error(`the ${SOURCE_NAMES[kind] ?? "password manager"} connection was removed`);
      const got = await fetchLogin(src, val.item);
      return { username: got.username, password: got.password, autoSubmit: vl.autoSubmit };
    }
    const rows = (await rowsFor(ctx.tenantId, botId)).filter((r) => r.site === site);
    const pw = rows.find((r) => r.kind === "password");
    if (pw) {
      try {
        const v = openLogin<{ username: string; password: string }>(
          pw.secretEnc,
          loginKey(ctx.tenantId),
          loginBinding(ctx.tenantId, botId, site, "password"),
        );
        return { username: v.username, password: v.password, autoSubmit: pw.autoSubmit };
      } catch {
        return null;
      }
    }
    const item = rows.find((r) => r.kind === "vault_item");
    if (!item) return null;
    // a password manager: fetched now, for this fill only (thrown errors are fixed sentences, never a value)
    const ref = openRef(ctx.tenantId, item);
    if (!ref) return null;
    const src = await loadSource(ctx.tenantId, ref.source);
    if (!src) throw new Error(`the ${SOURCE_NAMES[ref.source]} connection was removed`);
    const v = await fetchLogin(src, ref.item);
    return { username: v.username, password: v.password, autoSubmit: item.autoSubmit };
  }
}

async function usedFor(ctx: CallContext, rawSite: string, outcome: string) {
  {
    const site = normaliseSite(rawSite);
    const v = ctx.principal.kind === "bot" ? await vaultLoginFor(ctx.tenantId, ctx.principal.id, site) : null;
    if (v)
      await withTenant(db(), ctx.tenantId, (tx) =>
        tx
          .update(vaultItems)
          .set({ lastUsedAt: new Date(), useCount: sql`${vaultItems.useCount} + 1` })
          .where(and(eq(vaultItems.tenantId, ctx.tenantId), eq(vaultItems.id, v.id))),
      );
    if (ctx.principal.kind === "bot")
      await withTenant(db(), ctx.tenantId, (tx) =>
        tx
          .update(computerLogins)
          .set({ lastUsedAt: new Date() })
          .where(
            and(
              eq(computerLogins.tenantId, ctx.tenantId),
              eq(computerLogins.botId, ctx.principal.id),
              eq(computerLogins.site, site),
              inArray(computerLogins.kind, ["password", "vault_item"]),
            ),
          ),
      );
    await activity(ctx.tenantId, { id: null, email: ctx.principal.label }, "computer.sign_in", ctx.principal.id, {
      site,
      outcome: outcome.slice(0, 40),
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Password managers (on-prem only): Bitwarden / Vaultwarden and 1Password Connect

/** The source row of a kind: one connection of each kind per workspace (bot "", site = the kind). */
const sourceBinding = (tenantId: string, kind: SourceKind) => loginBinding(tenantId, "", kind, "vault_source");
const itemBinding = (tenantId: string, r: { botId: string; site: string }) =>
  loginBinding(tenantId, r.botId, r.site, "vault_item");

function openRef(tenantId: string, r: Row): { source: SourceKind; item: string } | null {
  try {
    return openLogin<{ source: SourceKind; item: string }>(r.secretEnc, loginKey(tenantId), itemBinding(tenantId, r));
  } catch {
    return null;
  }
}

function itemSource(tenantId: string, r: Row): string | null {
  const ref = openRef(tenantId, r);
  return ref ? SOURCE_NAMES[ref.source] : null;
}

/** What the page shows of a connection: its kind and server address, never a key, token or password. */
function sourceSummary(tenantId: string, r: Row) {
  return {
    id: r.id,
    kind: r.site as SourceKind,
    name: SOURCE_NAMES[r.site as SourceKind] ?? r.site,
    server: r.loginUrl,
    savedBy: r.savedBy,
    savedAt: r.createdAt,
    lastUsedAt: r.lastUsedAt,
    ok: (() => {
      try {
        openLogin(r.secretEnc, loginKey(tenantId), sourceBinding(tenantId, r.site as SourceKind));
        return true;
      } catch {
        return false;
      }
    })(),
  };
}

async function loadSource(tenantId: string, kind: SourceKind): Promise<PasswordSource | null> {
  const [r] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(computerLogins)
      .where(
        and(
          eq(computerLogins.tenantId, tenantId),
          eq(computerLogins.botId, ""),
          eq(computerLogins.site, kind),
          eq(computerLogins.kind, "vault_source"),
        ),
      ),
  );
  if (!r) return null;
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(computerLogins)
      .set({ lastUsedAt: new Date() })
      .where(and(eq(computerLogins.tenantId, tenantId), eq(computerLogins.id, r.id))),
  );
  return openLogin<PasswordSource>(r.secretEnc, loginKey(tenantId), sourceBinding(tenantId, kind));
}

function serverUrl(v: unknown, what: string): string {
  const s = String(v ?? "").trim();
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new HttpError(400, `Give the ${what} address, e.g. https://vault.example.org`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:")
    throw new HttpError(400, `The ${what} address must be http(s)`);
  if (u.username || u.password) throw new HttpError(400, `Put no user name or password in the ${what} address`);
  return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
}

const field = (v: unknown, what: string, max = 500) => {
  const s = String(v ?? "").trim();
  if (!s || s.length > max) throw new HttpError(400, `Give the ${what}`);
  return s;
};

/** An admin connects the workspace's Bitwarden / Vaultwarden or 1Password Connect (replacing an earlier one). */
export async function saveSource(ctx: TenantContext, b: Record<string, unknown>) {
  requireAdmin(ctx);
  await assertLoginsHere(ctx.tenantId);
  const kind = String(b.kind ?? "") as SourceKind;
  if (!SOURCE_KINDS.includes(kind)) throw new HttpError(400, "Choose Bitwarden or 1Password");
  let src: PasswordSource;
  if (kind === "bitwarden") {
    const clientId = field(b.clientId, "API key's client_id", 200);
    if (!/^user\.[0-9a-f-]{36}$/i.test(clientId))
      throw new HttpError(400, 'The client_id looks like "user.<id>" (Account settings, Security, Keys, API key)');
    src = {
      kind,
      serverUrl: serverUrl(b.serverUrl, "Bitwarden"),
      clientId,
      clientSecret: field(b.clientSecret, "API key's client_secret", 200),
      masterPassword: field(b.masterPassword, "master password", 500),
    };
  } else {
    src = {
      kind,
      connectUrl: serverUrl(b.connectUrl, "1Password Connect"),
      token: field(b.token, "Connect token", 4000),
    };
  }
  const server = src.kind === "bitwarden" ? src.serverUrl : src.connectUrl;
  await upsert(ctx.tenantId, {
    botId: "",
    site: kind,
    kind: "vault_source",
    secretEnc: sealLogin(src, loginKey(ctx.tenantId), sourceBinding(ctx.tenantId, kind)),
    loginUrl: server,
    savedBy: ctx.email,
  });
  await activity(ctx.tenantId, { id: ctx.userId, email: ctx.email }, "computer.password_source_saved", kind, {
    source: SOURCE_NAMES[kind],
    server: new URL(server).host,
  });
  return { ok: true, kind };
}

/**
 * An admin maps one bot's site to an item in a connected password manager. The item is read once now to check it
 * is a login with a password (nothing of it is kept or shown); after that it is read only at each sign-in.
 */
export async function mapSourceItem(ctx: TenantContext, b: Record<string, unknown>) {
  requireAdmin(ctx);
  await assertLoginsHere(ctx.tenantId);
  const bot = await botOf(ctx.tenantId, String(b.botId ?? ""));
  const { site, loginUrl } = await loginSite(ctx.tenantId, b.site, b.loginUrl);
  const { source, item } = await checkedSourceRef(ctx.tenantId, b.source, b.item);
  await saveVaultLogin(ctx, {
    botIds: [bot.id],
    site,
    value: { source, item },
    linked: source,
    loginUrl,
    autoSubmit: b.autoSubmit === true,
  });
  await activity(ctx.tenantId, { id: ctx.userId, email: ctx.email }, "computer.password_source_mapped", bot.id, {
    bot: bot.name,
    site,
    source: SOURCE_NAMES[source],
    signInWithoutAsking: b.autoSubmit === true,
  });
  await refreshEgress(ctx.tenantId, bot.id).catch(() => {});
  return { ok: true, site };
}
