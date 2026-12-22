import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { accessOf, limitsFor, planOf } from "@inferazo/core";
import { type Db, logActivity, tenantSettings, vaultItems, withTenant } from "@inferazo/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { CallContext, Principal, ToolResult } from "./types";

/**
 * Vault items (API keys, secrets, contacts, 2-step backup notes; packages/db/src/vault-schema.ts) on the gateway's side.
 *
 * A bot never sees a value. It names an item:
 *   - in a tool's arguments as {{vault:Name}} (or {{vault:Name.email}} for one field of a contact): the gateway fills
 *     the value in right before the connector runs (after the call was logged and, if needed, approved with the
 *     placeholder) and replaces the value with [vault:Name] in what comes back;
 *   - on its computer with fill_from_vault: deskctl types it into a field and masks that field in every picture.
 * Only bots listed on the item may use it, only with the connectors in use_in (placeholders) or on the item's sites
 * (computer). Every use is an activity entry naming the item, the bot and where; never the value.
 */
export type VaultKind = "api_key" | "secret" | "contact" | "backup_codes" | "login" | "payment";
export const VAULT_KINDS: VaultKind[] = ["api_key", "secret", "contact", "backup_codes", "login", "payment"];
export const CONTACT_FIELDS = ["name", "company", "email", "phone", "address", "city", "postcode", "country"] as const;
/**
 * A payment card (Settings → Vault → Payments): kept for people to see what is saved and to approve its use. A bot
 * may name it ({{vault:Card.number}}) only in a call a person approved first; never in one that runs by itself.
 */
export const PAYMENT_FIELDS = ["name", "number", "expiry", "cvc", "address", "postcode", "country"] as const;
/** The values of one item: { value } for api_key and secret, one entry per field for a contact, { notes } for backup. */
export type VaultValue = Record<string, string>;

// ---------------------------------------------------------------------------------------------------------------
// Encryption: AES-256-GCM, per-workspace key from the install key (HKDF, its own label), bound to the row.

export function vaultKey(install: Buffer, tenantId: string): Buffer {
  return Buffer.from(hkdfSync("sha256", install, tenantId, "inferazo-vault-items-v1", 32));
}
export const vaultBinding = (tenantId: string, id: string, kind: string) => `${tenantId}:${id}:${kind}`;

export function sealVault(value: VaultValue, key: Buffer, bind: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(bind, "utf8"));
  const enc = Buffer.concat([c.update(JSON.stringify(value), "utf8"), c.final()]);
  return ["v1", iv.toString("base64"), c.getAuthTag().toString("base64"), enc.toString("base64")].join(":");
}

export function openVault(blob: string, key: Buffer, bind: string): VaultValue {
  const [v, iv, tag, enc] = blob.split(":");
  if (v !== "v1" || !iv || !tag || !enc) throw new Error("Unknown vault format");
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  d.setAAD(Buffer.from(bind, "utf8"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(enc, "base64")), d.final()]).toString("utf8")) as VaultValue;
}

// ---------------------------------------------------------------------------------------------------------------
// Placeholders

const REF = /\{\{\s*vault:([^{}.]{1,80}?)(?:\.([a-z_]{1,30}))?\s*\}\}/g;

export interface VaultRef {
  name: string;
  field: string | null;
}

/** Every {{vault:...}} in the arguments (deep). */
export function vaultRefs(args: unknown): VaultRef[] {
  const out = new Map<string, VaultRef>();
  const walk = (v: unknown) => {
    if (typeof v === "string") {
      for (const m of v.matchAll(REF)) {
        const r = { name: m[1]!.trim(), field: m[2] ?? null };
        out.set(`${r.name.toLowerCase()}.${r.field ?? ""}`, r);
      }
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(args);
  return [...out.values()];
}

/** The arguments with each placeholder replaced (deep). `lookup` returns the value for a ref. */
export function fillRefs<T>(args: T, lookup: (r: VaultRef) => string): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string")
      return v.replace(REF, (_m, n: string, f?: string) => lookup({ name: n.trim(), field: f ?? null }));
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(args) as T;
}

/** Take every value out of a text (results, errors), longest first, as [vault:Name]. Values under 4 characters are
 *  not scrubbed (they would rewrite ordinary words). */
export function scrubText(text: string, secrets: { value: string; label: string }[]): string {
  let out = text;
  for (const s of [...secrets].sort((a, b) => b.value.length - a.value.length)) {
    if (s.value.length < 4) continue;
    out = out.split(s.value).join(`[vault:${s.label}]`);
  }
  return out;
}

export function scrubResult(r: ToolResult, secrets: { value: string; label: string }[]): ToolResult {
  if (!secrets.length) return r;
  return { ...r, content: r.content.map((c) => ({ ...c, text: scrubText(c.text, secrets) })) };
}

/** What the gateway asks of the vault (Gateway option `vault`). */
export interface GatewayVault {
  /**
   * Fill {{vault:...}} placeholders for this caller and connector. Returns the filled arguments and the values put in
   * (to scrub the result), or throws an Error whose message is safe to show (it never holds a value).
   */
  inject(
    tenantId: string,
    principal: Principal,
    connector: { id: string; handle: string; name: string },
    tool: string,
    args: Record<string, unknown>,
    /** approvedByPerson: a person approved this very call (payment items are filled in only then). */
    opts?: { approvedByPerson?: boolean },
  ): Promise<{ args: Record<string, unknown>; secrets: { value: string; label: string }[] }>;
  /** The kinds of the items named in the arguments (for the review of a held call). */
  kindsOf?(tenantId: string, names: string[]): Promise<{ name: string; kind: string }[]>;
}

/** What a computer's fill_from_vault asks of the vault (on-prem only). */
export interface DeskVault {
  /** Items this bot may type on its computer: name, kind, note and field names only. */
  list(ctx: CallContext): Promise<{ name: string; kind: VaultKind; note: string | null; fields: string[] }[]>;
  /** One value for this bot, or an error sentence (never holding a value). */
  value(
    ctx: CallContext,
    item: string,
    field: string | null,
  ): Promise<{ value: string; label: string; sites: string[] } | { error: string }>;
  used(ctx: CallContext, item: string, outcome: string, where: string): Promise<void>;
}

// ---------------------------------------------------------------------------------------------------------------
// The database side (both the web app's gateway and the worker's use it)

type Row = typeof vaultItems.$inferSelect;

export function fieldOf(kind: string, field: string | null): string {
  if (kind === "contact") return field ?? "name";
  if (kind === "payment") return field ?? "number";
  return "value";
}

export class PgVault implements GatewayVault, DeskVault {
  constructor(
    private readonly db: Db,
    private readonly install: () => Buffer,
    private readonly mode: "saas" | "onprem",
  ) {}

  private async find(tenantId: string, name: string): Promise<Row | undefined> {
    const [r] = await withTenant(this.db, tenantId, (tx) =>
      tx
        .select()
        .from(vaultItems)
        .where(
          and(
            eq(vaultItems.tenantId, tenantId),
            isNull(vaultItems.ownerId),
            sql`lower(${vaultItems.name}) = lower(${name})`,
          ),
        ),
    );
    return r;
  }

  /**
   * May bots of this workspace use the Vault? Always on an install. Hosted (Inferazo Cloud): when the plan includes it
   * (paid plans, not the free trial) and the workspace is not read-only (core plans.ts).
   */
  private async enabled(tenantId: string): Promise<boolean> {
    if (this.mode !== "saas") return true;
    const [s] = await withTenant(this.db, tenantId, (tx) =>
      tx.select().from(tenantSettings).where(eq(tenantSettings.tenantId, tenantId)),
    );
    if (!s) return false;
    const plan = planOf(s.plan);
    if (plan === "onprem") return false;
    return limitsFor(plan, s.seats).vault && accessOf(s).level === "full";
  }

  private open(r: Row): VaultValue {
    return openVault(r.secretEnc, vaultKey(this.install(), r.tenantId), vaultBinding(r.tenantId, r.id, r.kind));
  }

  /** Checks shared by both ways of use; returns the value or a safe error sentence. */
  private async valueFor(
    tenantId: string,
    principal: Principal,
    name: string,
    field: string | null,
  ): Promise<{ row: Row; value: string } | { error: string }> {
    if (principal.kind !== "bot") return { error: "Only bots fill in vault items" };
    const r = await this.find(tenantId, name);
    // Logins are for signing in on a computer (sign_in), never a value in a tool's arguments.
    if (!r || r.kind === "backup_codes" || r.kind === "login")
      return { error: `There is no vault item called "${name}"` };
    if (!r.botIds.includes(principal.id)) return { error: `This bot may not use the vault item "${r.name}"` };
    const f = fieldOf(r.kind, field);
    if (r.kind !== "contact" && r.kind !== "payment" && field && field !== "value")
      return { error: `"${r.name}" has no field ${field}` };
    let v: VaultValue;
    try {
      v = this.open(r);
    } catch {
      return { error: `The vault item "${r.name}" could not be opened` };
    }
    const value = v[f];
    if (typeof value !== "string" || !value) return { error: `"${r.name}" has no ${f}` };
    return { row: r, value };
  }

  private async audit(tenantId: string, principal: Principal, r: Row, detail: Record<string, unknown>) {
    await withTenant(this.db, tenantId, async (tx) => {
      await tx
        .update(vaultItems)
        .set({ useCount: sql`${vaultItems.useCount} + 1`, lastUsedAt: new Date() })
        .where(and(eq(vaultItems.tenantId, tenantId), eq(vaultItems.id, r.id)));
      await logActivity(tx, {
        tenantId,
        actorEmail: principal.kind === "bot" ? `bot:${principal.label}` : principal.label,
        action: "vault.use",
        targetType: "vault_item",
        targetId: r.id,
        detail: { vault_item: r.name, kind: r.kind, bot_id: principal.id, ...detail },
      });
    });
  }

  async inject(
    tenantId: string,
    principal: Principal,
    connector: { id: string; handle: string; name: string },
    tool: string,
    args: Record<string, unknown>,
    opts: { approvedByPerson?: boolean } = {},
  ) {
    const refs = vaultRefs(args);
    if (!refs.length) return { args, secrets: [] };
    if (!(await this.enabled(tenantId)))
      throw new Error("The vault comes with the Personal, Pro and Team plans and with your own server");
    const got = new Map<string, { value: string; label: string }>();
    for (const ref of refs) {
      const v = await this.valueFor(tenantId, principal, ref.name, ref.field);
      if ("error" in v) throw new Error(v.error);
      if (v.row.kind === "payment" && !opts.approvedByPerson)
        throw new Error(
          `"${v.row.name}" is a payment card: it is used only in a step a person approves first. Ask for approval (on a computer: confirmed_action).`,
        );
      if (!v.row.useIn.includes(connector.handle))
        throw new Error(`The vault item "${v.row.name}" may not be used with ${connector.name}`);
      got.set(`${ref.name.toLowerCase()}.${ref.field ?? ""}`, {
        value: v.value,
        label: ref.field ? `${v.row.name}.${ref.field}` : v.row.name,
      });
      await this.audit(tenantId, principal, v.row, { where: connector.handle, tool, field: ref.field });
    }
    const filled = fillRefs(args, (r) => got.get(`${r.name.toLowerCase()}.${r.field ?? ""}`)?.value ?? "");
    return { args: filled, secrets: [...got.values()] };
  }

  async kindsOf(tenantId: string, names: string[]) {
    const out: { name: string; kind: string }[] = [];
    for (const n of [...new Set(names.map((x) => x.toLowerCase()))].slice(0, 20)) {
      const r = await this.find(tenantId, n);
      if (r) out.push({ name: r.name, kind: r.kind });
    }
    return out;
  }

  async list(ctx: CallContext) {
    if (ctx.principal.kind !== "bot" || !(await this.enabled(ctx.tenantId))) return [];
    const rows = await withTenant(this.db, ctx.tenantId, (tx) =>
      tx
        .select()
        .from(vaultItems)
        .where(and(eq(vaultItems.tenantId, ctx.tenantId), isNull(vaultItems.ownerId))),
    );
    return rows
      .filter((r) => r.kind !== "backup_codes" && r.kind !== "login" && r.botIds.includes(ctx.principal.id))
      .map((r) => ({ name: r.name, kind: r.kind as VaultKind, note: r.note, fields: r.fields }));
  }

  async value(ctx: CallContext, item: string, field: string | null) {
    if (!(await this.enabled(ctx.tenantId)))
      return { error: "The vault comes with the Personal, Pro and Team plans and with your own server" };
    const v = await this.valueFor(ctx.tenantId, ctx.principal, item, field);
    if ("error" in v) return v;
    return { value: v.value, label: field ? `${v.row.name}.${field}` : v.row.name, sites: v.row.sites };
  }

  async used(ctx: CallContext, item: string, outcome: string, where: string) {
    const r = await this.find(ctx.tenantId, item);
    if (r) await this.audit(ctx.tenantId, ctx.principal, r, { where, outcome: outcome.slice(0, 40) });
  }
}
