import { loadConfig } from "@inferazo/core";
import { bots, logActivity, vaultItems, withTenant } from "@inferazo/db";
import {
  CONTACT_FIELDS,
  installKey,
  openVault,
  PAYMENT_FIELDS,
  PgVault,
  sealVault,
  VAULT_KINDS,
  type VaultKind,
  type VaultValue,
  vaultBinding,
  vaultKey,
} from "@inferazo/gateway";
import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { ADMIN_ROLES, type TenantContext } from "./context";
import { assertFeature, entitlements } from "./entitlements";
import { HttpError } from "./http";
import { db } from "./services";
import { type ImportResult, parseVaultExport } from "./vault-import";
import { loadVaultSwitches } from "./vault-switches";

/**
 * One vault (Settings → Vault, like Grok Bot's: All | Logins | Payments | Contact info | API keys & secrets; Profile →
 * Backup notes). Rules and storage: packages/db/src/vault-schema.ts; use by bots: packages/gateway/src/vault-items.ts.
 *
 *   - Logins (kind login): the site, the bots that sign in with it on their computers (sign_in; the password never
 *     reaches a model) and "Sign in without asking". Saved and checked by computer-logins.ts (allow-list, password
 *     managers); listed here with the computers' saved browser sessions and the password-manager connections.
 *   - Payments (kind payment): a card people can see (brand, last 4, expiry) and approve the use of. A bot never uses
 *     one by itself: only in a step a person approved (gateway: approvedByPerson; computer steps: the hard floor).
 *   - Contact info, API keys and secrets: as before.
 *
 *   - Shared items (api_key, secret, contact): admins add, change and delete them and pick the bots that may use them.
 *     Nobody reads a value back through the app after saving: the list shows names, kinds and field names only.
 *   - backup_codes: each person's own notes. Only they list and read them (to sign in by hand); never a bot, never an
 *     admin.
 *   - Plan-gated (entitlements.ts): an install and paid Inferazo Cloud plans; the free trial refuses it (403).
 */
export const MAX_VALUE = 4000;

const saas = () => loadConfig().mode === "saas";
const install = () =>
  installKey({ CONNECTOR_SECRET_KEY: process.env.CONNECTOR_SECRET_KEY, APP_SECRET: loadConfig().appSecret });
const keyFor = (tenantId: string) => vaultKey(install(), tenantId);
export const pgVault = () => new PgVault(db(), install, loadConfig().mode);

/** The plan includes the Vault (always on an install; paid Inferazo Cloud plans; not the free trial). */
export async function assertVaultHere(tenantId: string) {
  const e = await entitlements(tenantId);
  if (e.mode !== "saas") return;
  if (!e.limits?.vault)
    throw new HttpError(
      403,
      "The vault comes with the Personal, Pro and Team plans and with your own server. Upgrade at Settings → Plan & billing.",
      "vault_onprem_only",
    );
  assertFeature(e, "vault", "The vault");
}

/** Listing: shown whenever the plan includes it (also read-only, so items can be seen and deleted). */
const vaultListed = async (tenantId: string) => !saas() || !!(await entitlements(tenantId)).limits?.vault;
const isAdmin = (ctx: TenantContext) => (ADMIN_ROLES as readonly string[]).includes(ctx.role);
function requireAdmin(ctx: TenantContext) {
  if (!isAdmin(ctx)) throw new HttpError(403, "Only workspace admins can do this", "forbidden");
}

type Row = typeof vaultItems.$inferSelect;

function view(r: Row, botNames: Map<string, string>, extra: Record<string, unknown> = {}) {
  return {
    ...extra,
    id: r.id,
    kind: r.kind as VaultKind,
    name: r.name,
    note: r.note,
    fields: r.fields,
    bots: r.botIds.map((id) => ({ id, name: botNames.get(id) ?? "(removed bot)" })),
    useIn: r.useIn,
    sites: r.sites,
    source: r.source,
    useCount: r.useCount,
    lastUsedAt: r.lastUsedAt,
    createdByEmail: r.createdByEmail,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    // logins
    site: r.site,
    loginUrl: r.loginUrl,
    autoSubmit: r.autoSubmit,
    linked: r.linked,
    // payments: what people see of a card, never the number
    display: r.display,
  };
}

async function audit(ctx: TenantContext, action: string, id: string, detail: Record<string, unknown>) {
  await withTenant(db(), ctx.tenantId, (tx) =>
    logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action,
      targetType: "vault_item",
      targetId: id,
      detail,
    }),
  );
}

async function botMap(tenantId: string) {
  const rows = await withTenant(db(), tenantId, (tx) =>
    tx.select({ id: bots.id, name: bots.name }).from(bots).where(eq(bots.tenantId, tenantId)),
  );
  return new Map(rows.map((b) => [b.id, b.name]));
}

// ---------------------------------------------------------------------------------------------------------------
// Input checks

/** Drops control characters (keeps tab and newlines), trims and caps. */
const clean = (v: unknown, cap: number) =>
  [...String(v ?? "")]
    .filter((ch) => {
      const c = ch.charCodeAt(0);
      return c >= 32 || c === 9 || c === 10 || c === 13;
    })
    .join("")
    .trim()
    .slice(0, cap);

export function valueFromInput(kind: VaultKind, b: Record<string, unknown>): VaultValue {
  if (kind === "contact") {
    // The fields come in their own object: "name" at the top is the item's name.
    const c = (b.contact && typeof b.contact === "object" ? b.contact : {}) as Record<string, unknown>;
    const out: VaultValue = {};
    for (const f of CONTACT_FIELDS) {
      const v = clean(c[f], 500);
      if (v) out[f] = v;
    }
    if (!Object.keys(out).length) throw new HttpError(400, "Fill in at least one contact field");
    return out;
  }
  if (kind === "payment") {
    const c = (b.payment && typeof b.payment === "object" ? b.payment : {}) as Record<string, unknown>;
    const out: VaultValue = {};
    for (const f of PAYMENT_FIELDS) {
      const v = clean(c[f], 300);
      if (v) out[f] = v;
    }
    const digits = (out.number ?? "").replace(/[\s-]/g, "");
    if (!/^\d{12,19}$/.test(digits) || !luhn(digits)) throw new HttpError(400, "Give a valid card number");
    out.number = digits;
    if (!out.expiry || !/^(0[1-9]|1[0-2])\s*\/\s*(\d{2}|\d{4})$/.test(out.expiry))
      throw new HttpError(400, "Give the expiry as MM/YY");
    if (out.cvc && !/^\d{3,4}$/.test(out.cvc)) throw new HttpError(400, "The security code is 3 or 4 digits");
    return out;
  }
  if (kind === "backup_codes") {
    const notes = String(b.notes ?? b.value ?? "").slice(0, MAX_VALUE);
    if (!notes.trim()) throw new HttpError(400, "Write the backup codes or notes");
    return { notes };
  }
  const value = String(b.value ?? "").trim();
  if (!value || value.length > MAX_VALUE) throw new HttpError(400, "Give the value (up to 4,000 characters)");
  return { value };
}

function luhn(d: string): boolean {
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let x = Number(d[d.length - 1 - i]);
    if (i % 2 === 1) {
      x *= 2;
      if (x > 9) x -= 9;
    }
    sum += x;
  }
  return sum % 10 === 0;
}

/** What a card shows without being opened: brand, the last 4 digits and the expiry. */
export function cardDisplay(v: VaultValue): Record<string, string> {
  const n = v.number ?? "";
  const brand = /^4/.test(n)
    ? "Visa"
    : /^(5[1-5]|2[2-7])/.test(n)
      ? "Mastercard"
      : /^3[47]/.test(n)
        ? "American Express"
        : /^6(011|5)/.test(n)
          ? "Discover"
          : "Card";
  return { brand, last4: n.slice(-4), expiry: (v.expiry ?? "").replace(/\s+/g, "") };
}

const hostRe = /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const handleRe = /^[a-z0-9][a-z0-9_-]{0,62}$/;
function list(v: unknown, re: RegExp, what: string, cap = 30): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new HttpError(400, `${what} must be a list`);
  const out = [...new Set(v.map((x) => String(x).trim().toLowerCase()).filter(Boolean))];
  if (out.length > cap) throw new HttpError(400, `At most ${cap} ${what}`);
  const bad = out.find((x) => !re.test(x));
  if (bad) throw new HttpError(400, `Not a valid ${what.replace(/s$/, "")}: ${bad.slice(0, 60)}`);
  return out;
}

async function botIdsFrom(ctx: TenantContext, v: unknown): Promise<string[]> {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new HttpError(400, "botIds must be a list");
  const known = await botMap(ctx.tenantId);
  const ids = [...new Set(v.map(String))];
  const missing = ids.find((id) => !known.has(id));
  if (missing) throw new HttpError(400, "One of the bots was not found");
  return ids;
}

function nameFrom(v: unknown): string {
  const n = clean(v, 80).replace(/[{}.]/g, " ").replace(/\s+/g, " ").trim();
  if (!n) throw new HttpError(400, "Give the item a name");
  return n;
}

// ---------------------------------------------------------------------------------------------------------------
// Shared items (admins)

export async function listItems(ctx: TenantContext) {
  if (!(await vaultListed(ctx.tenantId))) return { available: false as const, items: [], sessions: [], sources: [] };
  requireAdmin(ctx);
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(vaultItems)
      .where(and(eq(vaultItems.tenantId, ctx.tenantId), isNull(vaultItems.ownerId)))
      .orderBy(asc(vaultItems.name)),
  );
  const names = await botMap(ctx.tenantId);
  const logins = await import("./computer-logins");
  // Saved browser sessions (a bot's computer stays signed in) and password-manager connections: the Logins tab.
  const rest = await logins.listLogins(ctx);
  const sessions = rest.available ? rest.logins.filter((l) => l.kind === "session") : [];
  return {
    available: true as const,
    items: rows.map((r) =>
      view(
        r,
        names,
        r.kind === "login"
          ? {
              account: logins.vaultLoginAccount(r),
              linkedName: r.linked ? logins.linkedSourceName(ctx.tenantId, r) : null,
            }
          : {},
      ),
    ),
    sessions,
    sources: rest.available ? (rest.sources ?? []) : [],
    // Members' own logins (Settings → Vault → Who can do what): admins see that they exist and may remove them,
    // never the username or password.
    personalLogins: (
      await withTenant(db(), ctx.tenantId, (tx) =>
        tx
          .select({
            id: vaultItems.id,
            site: vaultItems.site,
            owner: vaultItems.createdByEmail,
            createdAt: vaultItems.createdAt,
            lastUsedAt: vaultItems.lastUsedAt,
            useCount: vaultItems.useCount,
          })
          .from(vaultItems)
          .where(
            and(eq(vaultItems.tenantId, ctx.tenantId), eq(vaultItems.kind, "login"), isNotNull(vaultItems.ownerId)),
          )
          .orderBy(asc(vaultItems.site)),
      )
    ).map((r) => ({ ...r, site: r.site ?? "" })),
    switches: await loadVaultSwitches(ctx.tenantId),
  };
}

/** {{vault:Name}} matches names whatever the case, so a name is unique whatever the case (per owner). */
async function assertNameFree(ctx: TenantContext, name: string, ownerId: string | null, except?: string) {
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select({ id: vaultItems.id })
      .from(vaultItems)
      .where(
        and(
          eq(vaultItems.tenantId, ctx.tenantId),
          ownerId ? eq(vaultItems.ownerId, ownerId) : isNull(vaultItems.ownerId),
          sql`lower(${vaultItems.name}) = lower(${name})`,
        ),
      ),
  );
  if (rows.some((r) => r.id !== except))
    throw new HttpError(409, `There is already a vault item called "${name}"`, "duplicate");
}

async function insertItem(
  ctx: TenantContext,
  v: {
    kind: VaultKind;
    name: string;
    note: string | null;
    value: VaultValue;
    botIds: string[];
    useIn: string[];
    sites: string[];
    ownerId: string | null;
    source: string;
  },
) {
  const id = crypto.randomUUID();
  await assertNameFree(ctx, v.name, v.ownerId);
  try {
    await withTenant(db(), ctx.tenantId, (tx) =>
      tx.insert(vaultItems).values({
        id,
        tenantId: ctx.tenantId,
        kind: v.kind,
        name: v.name,
        note: v.note,
        secretEnc: sealVault(v.value, keyFor(ctx.tenantId), vaultBinding(ctx.tenantId, id, v.kind)),
        fields: v.kind === "contact" || v.kind === "payment" ? Object.keys(v.value) : [],
        botIds: v.botIds,
        useIn: v.useIn,
        sites: v.sites,
        ownerId: v.ownerId,
        createdBy: ctx.userId,
        createdByEmail: ctx.email,
        source: v.source,
        ...(v.kind === "payment" ? { display: cardDisplay(v.value) } : {}),
      }),
    );
  } catch (e) {
    if (
      /vault_items_name_idx|duplicate key/.test(
        String((e as Error).message) + String((e as { cause?: Error }).cause?.message),
      )
    )
      throw new HttpError(409, `There is already a vault item called "${v.name}"`, "duplicate");
    throw e;
  }
  return id;
}

export async function createItem(ctx: TenantContext, b: Record<string, unknown>) {
  await assertVaultHere(ctx.tenantId);
  const kind = b.kind as VaultKind;
  if (!VAULT_KINDS.includes(kind)) throw new HttpError(400, `kind is one of ${VAULT_KINDS.join(", ")}`);
  if (kind === "backup_codes") return createBackupNote(ctx, b);
  requireAdmin(ctx);
  if (kind === "login") return saveLogin(ctx, b);
  const id = await insertItem(ctx, {
    kind,
    name: nameFrom(b.name),
    note: clean(b.note, 300) || null,
    value: valueFromInput(kind, b),
    botIds: await botIdsFrom(ctx, b.botIds),
    useIn: list(b.useIn, handleRe, "connectors"),
    sites: list(b.sites, hostRe, "sites"),
    ownerId: null,
    source: "manual",
  });
  await audit(ctx, "vault.item_add", id, { kind, vault_item: nameFrom(b.name) });
  return { id };
}

async function loadShared(ctx: TenantContext, id: string): Promise<Row> {
  const [r] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(vaultItems)
      .where(and(eq(vaultItems.tenantId, ctx.tenantId), eq(vaultItems.id, id), isNull(vaultItems.ownerId))),
  );
  if (!r) throw new HttpError(404, "Not found");
  return r;
}

/** Change who may use it, where, its note or name; a new value replaces the old one (the old is never shown). */
export async function updateItem(ctx: TenantContext, id: string, b: Record<string, unknown>) {
  await assertVaultHere(ctx.tenantId);
  requireAdmin(ctx);
  const r = await loadShared(ctx, id);
  const kind = r.kind as VaultKind;
  if (kind === "login") return saveLogin(ctx, b, r);
  const set: Partial<typeof vaultItems.$inferInsert> = { updatedAt: new Date() };
  if (b.name !== undefined) {
    set.name = nameFrom(b.name);
    await assertNameFree(ctx, set.name, null, id);
  }
  if (b.note !== undefined) set.note = clean(b.note, 300) || null;
  if (b.botIds !== undefined) set.botIds = await botIdsFrom(ctx, b.botIds);
  if (b.useIn !== undefined) set.useIn = list(b.useIn, handleRe, "connectors");
  if (b.sites !== undefined) set.sites = list(b.sites, hostRe, "sites");
  const newValue =
    kind === "contact" ? b.contact !== undefined : kind === "payment" ? b.payment !== undefined : b.value !== undefined;
  if (newValue) {
    const v = valueFromInput(kind, b);
    set.secretEnc = sealVault(v, keyFor(ctx.tenantId), vaultBinding(ctx.tenantId, id, kind));
    if (kind === "contact" || kind === "payment") set.fields = Object.keys(v);
    if (kind === "payment") set.display = cardDisplay(v);
  }
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .update(vaultItems)
      .set(set)
      .where(and(eq(vaultItems.tenantId, ctx.tenantId), eq(vaultItems.id, id))),
  );
  await audit(ctx, "vault.item_change", id, {
    vault_item: set.name ?? r.name,
    value_changed: newValue,
    bots: set.botIds?.length,
  });
  return { ok: true };
}

export async function deleteItem(ctx: TenantContext, id: string) {
  // Deleting is always allowed (also after a downgrade or when read-only): people may remove their secrets.
  const [r] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(vaultItems)
      .where(and(eq(vaultItems.tenantId, ctx.tenantId), eq(vaultItems.id, id))),
  );
  // A backup note is only ever its owner's: anyone else gets "not found". A member's own login: its owner, or an
  // admin (who can see that it exists, never what is in it), may remove it.
  const adminRemovesPersonalLogin = !!r?.ownerId && r.kind === "login" && isAdmin(ctx);
  if (!r || (r.ownerId && r.ownerId !== ctx.userId && !adminRemovesPersonalLogin))
    throw new HttpError(404, "Not found");
  if (!r.ownerId) requireAdmin(ctx);
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx.delete(vaultItems).where(and(eq(vaultItems.tenantId, ctx.tenantId), eq(vaultItems.id, id))),
  );
  await audit(ctx, "vault.item_remove", id, { kind: r.kind, vault_item: r.ownerId ? null : r.name });
  if (r.kind === "login") {
    const { refreshEgress } = await import("./computer-logins");
    for (const botId of r.botIds) await refreshEgress(ctx.tenantId, botId).catch(() => {});
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------------------------
// Logins (computer-logins.ts checks the site and the password manager, and seals it)

/**
 * Add a login, or change one (`cur`): the site, a username and password (or a password-manager item: source + item),
 * the bots that sign in with it, the sign-in address and "Sign in without asking". A change keeps the password unless
 * a new one is given; it is never shown back.
 */
async function saveLogin(ctx: TenantContext, b: Record<string, unknown>, cur?: Row) {
  const logins = await import("./computer-logins");
  await logins.assertLoginsHere(ctx.tenantId);
  const { site, loginUrl } = await logins.loginSite(
    ctx.tenantId,
    b.site ?? cur?.site,
    b.loginUrl !== undefined ? b.loginUrl : cur?.loginUrl,
  );
  const botIds = b.botIds !== undefined ? await botIdsFrom(ctx, b.botIds) : (cur?.botIds ?? []);
  const name = b.name !== undefined ? nameFrom(b.name) : undefined;
  if (name && cur) await assertNameFree(ctx, name, null, cur.id);
  let value: Record<string, string> | null = null;
  let linked: string | null = cur?.linked ?? null;
  if (b.source) {
    const ref = await logins.checkedSourceRef(ctx.tenantId, b.source, b.item);
    value = ref;
    linked = ref.source;
  } else if (b.password !== undefined) {
    const password = String(b.password ?? "");
    if (!password || password.length > 500) throw new HttpError(400, "Give the password (up to 500 characters)");
    value = { username: clean(b.username, 200), password };
    linked = null;
  } else if (cur) {
    value = logins.openVaultLogin(cur);
    if (b.username !== undefined && !cur.linked) value = { ...value, username: clean(b.username, 200) };
  }
  if (!value) throw new HttpError(400, "Give the password, or pick a password manager item");
  const autoSubmit = b.autoSubmit !== undefined ? b.autoSubmit === true : (cur?.autoSubmit ?? false);
  const { id, created } = await logins.saveVaultLogin(ctx, {
    id: cur?.id,
    name,
    botIds,
    site,
    value,
    linked: linked as never,
    loginUrl,
    autoSubmit,
    ...(b.note !== undefined ? { note: clean(b.note, 300) || null } : {}),
  });
  await audit(ctx, created ? "vault.item_add" : "vault.item_change", id, {
    kind: "login",
    site,
    bots: botIds.length,
    signInWithoutAsking: autoSubmit,
    ...(created ? {} : { value_changed: b.password !== undefined || !!b.source }),
  });
  return created ? { id } : { ok: true, id };
}

// ---------------------------------------------------------------------------------------------------------------
// 2-step backup notes: each person's own

export async function createBackupNote(ctx: TenantContext, b: Record<string, unknown>) {
  await assertVaultHere(ctx.tenantId);
  const id = await insertItem(ctx, {
    kind: "backup_codes",
    name: nameFrom(b.name),
    note: null,
    value: valueFromInput("backup_codes", b),
    botIds: [],
    useIn: [],
    sites: [],
    ownerId: ctx.userId,
    source: "manual",
  });
  await audit(ctx, "vault.item_add", id, { kind: "backup_codes" });
  return { id };
}

export async function listBackupNotes(ctx: TenantContext) {
  if (!(await vaultListed(ctx.tenantId))) return { available: false as const, notes: [] };
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(vaultItems)
      .where(
        and(
          eq(vaultItems.tenantId, ctx.tenantId),
          eq(vaultItems.ownerId, ctx.userId),
          eq(vaultItems.kind, "backup_codes"),
        ),
      )
      .orderBy(asc(vaultItems.name)),
  );
  return {
    available: true as const,
    notes: rows.map((r) => ({ id: r.id, name: r.name, createdAt: r.createdAt, lastUsedAt: r.lastUsedAt })),
  };
}

/** The person opens their own note to read it (logged, without the text). */
export async function readBackupNote(ctx: TenantContext, id: string) {
  await assertVaultHere(ctx.tenantId);
  const [r] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(vaultItems)
      .where(and(eq(vaultItems.tenantId, ctx.tenantId), eq(vaultItems.id, id), eq(vaultItems.ownerId, ctx.userId))),
  );
  if (r?.kind !== "backup_codes") throw new HttpError(404, "Not found");
  const v = openVault(r.secretEnc, keyFor(ctx.tenantId), vaultBinding(ctx.tenantId, r.id, r.kind));
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .update(vaultItems)
      .set({ lastUsedAt: new Date(), useCount: sql`${vaultItems.useCount} + 1` })
      .where(and(eq(vaultItems.tenantId, ctx.tenantId), eq(vaultItems.id, id))),
  );
  await audit(ctx, "vault.backup_read", id, {});
  return { id: r.id, name: r.name, notes: v.notes ?? "" };
}

// ---------------------------------------------------------------------------------------------------------------
// Import (CSV, Bitwarden, 1Password): read here, on this server; nothing in the file goes anywhere else.

/** What the person sees before saving: no value, ever. */
export function importPreview(r: ImportResult) {
  return {
    source: r.source,
    rows: r.rows.map((x, index) => ({
      index,
      kind: x.kind,
      name: x.name,
      site: x.site,
      fields: x.kind === "contact" ? Object.keys(x.value) : x.kind === "login" && x.value.username ? ["username"] : [],
    })),
    skipped: r.skipped.slice(0, 200),
  };
}

function readExport(filename: string, bytes: Uint8Array): ImportResult {
  try {
    return parseVaultExport(filename, bytes);
  } catch (e) {
    throw new HttpError(400, (e as Error).message, "bad_import");
  }
}

/**
 * Without `pick`: the preview. With it: saves the picked rows. Logins become saved logins for each chosen bot (the site
 * must be on the computer's allow-list); the rest become vault items shared with the chosen bots. Rows that fail are
 * reported by name with the reason; the others are saved.
 */
export async function importExport(
  ctx: TenantContext,
  filename: string,
  bytes: Uint8Array,
  pick?: { indices: number[]; botIds: unknown; useIn: unknown },
) {
  await assertVaultHere(ctx.tenantId);
  requireAdmin(ctx);
  const parsed = readExport(filename, bytes);
  if (!pick) return importPreview(parsed);
  const botIds = await botIdsFrom(ctx, pick.botIds);
  const useIn = list(pick.useIn, handleRe, "connectors");
  const want = new Set(pick.indices.filter((i) => Number.isInteger(i)));
  const saved: string[] = [];
  const failed: { name: string; reason: string }[] = [];
  for (const [i, row] of parsed.rows.entries()) {
    if (!want.has(i)) continue;
    try {
      if (row.kind === "login") {
        if (!botIds.length) throw new HttpError(400, "Pick the bot that signs in with it");
        if (!row.value.password) throw new HttpError(400, "It has no password");
        // One Login in the vault, shared with every bot picked.
        const logins = await import("./computer-logins");
        const { site, loginUrl } = await logins.loginSite(
          ctx.tenantId,
          row.site,
          row.value.url && /^https?:\/\//.test(row.value.url) ? row.value.url : undefined,
        );
        await logins.saveVaultLogin(ctx, {
          botIds,
          site,
          value: { username: row.value.username ?? "", password: row.value.password ?? "" },
          linked: null,
          loginUrl,
          autoSubmit: false,
        });
      } else {
        await insertItem(ctx, {
          kind: row.kind,
          name: nameFrom(row.name),
          note: row.note ? row.note.slice(0, 300) : null,
          value: row.value,
          botIds,
          useIn,
          sites: [],
          ownerId: null,
          source: parsed.source,
        });
      }
      saved.push(row.name);
    } catch (e) {
      failed.push({ name: row.name, reason: e instanceof HttpError ? e.message : "Could not be saved" });
    }
  }
  await audit(ctx, "vault.import", "import", {
    source: parsed.source,
    saved: saved.length,
    failed: failed.length,
    skipped: parsed.skipped.length,
  });
  return { saved: saved.length, failed, skipped: parsed.skipped.length };
}

export { insertItem as insertVaultItem, nameFrom as vaultName };
