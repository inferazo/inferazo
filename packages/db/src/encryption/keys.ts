import { createHash, hkdfSync, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  contentEncryptionOff,
  type Keyring,
  log,
  newKeyId,
  openWith,
  registerKeyringLoader,
  SYSTEM_TENANT,
  sealWith,
} from "@inferazo/core";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db, Tx } from "../client";
import { type ByokConfig, contentEncryption, contentKeys } from "../encryption-schema";
import { type KekProvider, keyStoreDir, LocalKek, loadKekPlugin, masterKey, VaultTransitKek } from "./kek";

/**
 * A workspace's keyring: its data keys, unwrapped in memory (kek.ts) and kept for a short time, so a request does not
 * call the key service each time. withTenant() (client.ts) asks for it before every transaction.
 *
 * Cache: CONTENT_KEY_CACHE_SECONDS (default 300 with the local KEK, 60 with Vault or the workspace's own key). A value
 * sealed under a key this process hasn't loaded yet (another process rotated) makes withTenant() reload once.
 */
type Env = Record<string, string | undefined>;

interface Cached {
  kr: Keyring | null;
  at: number;
  ttlMs: number;
}

const G = Symbol.for("inferazo.contentKeys");
const gs = globalThis as unknown as {
  [G]?: { cache: Map<string, Cached>; inflight: Map<string, Promise<Keyring | null>>; warned: boolean; db?: Db };
};
gs[G] ??= { cache: new Map(), inflight: new Map(), warned: false };
const state: NonNullable<(typeof gs)[typeof G]> = gs[G];

export function forgetKeyring(tenantId?: string): void {
  if (tenantId) state.cache.delete(tenantId);
  else state.cache.clear();
}

/** Default for workspaces with no setting yet: on, unless CONTENT_ENCRYPTION_DEFAULT=off. */
export function encryptionOnByDefault(env: Env = process.env): boolean {
  return env.CONTENT_ENCRYPTION_DEFAULT !== "off";
}

function cacheMs(provider: string, env: Env = process.env): number {
  const s = Number(env.CONTENT_KEY_CACHE_SECONDS);
  if (Number.isFinite(s) && s >= 0) return s * 1000;
  return provider === "local" ? 300_000 : 60_000;
}

// ---------------------------------------------------------------------------------------------------------------
// KEK providers

let installKek: Promise<KekProvider | null> | null = null;

/** The install's KEK (CONTENT_KEK: local, vault or plugin), or null when no master key is configured. */
export function installProvider(env: Env = process.env): Promise<KekProvider | null> {
  installKek ??= (async () => {
    const kind = env.CONTENT_KEK ?? (env.CONTENT_KEK_PLUGIN ? "plugin" : "local");
    if (kind === "plugin") {
      if (!env.CONTENT_KEK_PLUGIN) throw new Error("CONTENT_KEK=plugin needs CONTENT_KEK_PLUGIN");
      return loadKekPlugin(env.CONTENT_KEK_PLUGIN, env);
    }
    if (kind === "vault") {
      const token =
        env.VAULT_TOKEN ?? (env.VAULT_TOKEN_FILE ? (await readFile(env.VAULT_TOKEN_FILE, "utf8")).trim() : "");
      if (!env.VAULT_ADDR || !token) throw new Error("CONTENT_KEK=vault needs VAULT_ADDR and VAULT_TOKEN");
      return new VaultTransitKek({
        addr: env.VAULT_ADDR,
        token,
        mount: env.VAULT_TRANSIT_MOUNT,
        namespace: env.VAULT_NAMESPACE,
        keyPrefix: env.VAULT_KEY_PREFIX,
      });
    }
    const m = await masterKey(env);
    return m ? new LocalKek(m, keyStoreDir(env)) : null;
  })();
  installKek.catch(() => {
    installKek = null;
  });
  return installKek;
}

/** Tests: forget the install provider so a changed env is read again. */
export function resetKeyProviders(): void {
  installKek = null;
  state.cache.clear();
}

async function byokSealKey(): Promise<Buffer> {
  const m = await masterKey();
  if (!m) throw new Error("Set APP_SECRET or CONTENT_MASTER_KEY to keep a key service token");
  return Buffer.from(hkdfSync("sha256", m, "inferazo-byok", "token-v1", 32));
}

export async function sealByokToken(tenantId: string, token: string): Promise<string> {
  return sealWith(tenantId, "kbyok", await byokSealKey(), "content_encryption.byok_token", token);
}

async function openByokToken(tenantId: string, enc: string): Promise<string> {
  const key = await byokSealKey();
  return openWith(
    { tenantId, enabled: true, active: null, keys: new Map([["kbyok", key]]) },
    "content_encryption.byok_token",
    enc,
  );
}

/** The provider for a workspace's setting row. */
export async function providerFor(
  tenantId: string,
  row: { provider: string; byok: ByokConfig | null; byokTokenEnc: string | null } | undefined,
): Promise<KekProvider | null> {
  if (row?.provider === "byok") {
    if (!row.byok || !row.byokTokenEnc) throw new Error("This workspace's own key is not set up");
    return new VaultTransitKek({
      addr: row.byok.addr,
      mount: row.byok.mount,
      keyName: row.byok.keyName,
      namespace: row.byok.namespace,
      token: await openByokToken(tenantId, row.byokTokenEnc),
      customerOwned: true,
    });
  }
  return installProvider();
}

/** Which provider a wrapped key needs (a key wrapped by the install KEK before the workspace switched to its own). */
async function providerForKey(
  tenantId: string,
  kekProvider: string,
  row: { provider: string; byok: ByokConfig | null; byokTokenEnc: string | null } | undefined,
): Promise<KekProvider | null> {
  if (kekProvider === "byok") return providerFor(tenantId, row?.provider === "byok" ? row : previousByok.get(tenantId));
  return installProvider();
}

/** While a workspace moves off its own key, the old setting (its keys are still wrapped by it until rewrapped). */
const previousByok = new Map<string, { provider: string; byok: ByokConfig | null; byokTokenEnc: string | null }>();

/**
 * Switch the workspace's KEK: to its own Vault/OpenBao Transit key (byok), or back to the server's (local/install).
 * The new key is tried first (wrap and unwrap a test key), then every data key is re-wrapped under it. Content is
 * not touched.
 */
export async function setKekSource(
  db: Db,
  tenantId: string,
  next: { provider: "byok"; byok: ByokConfig; token: string } | { provider: "install" },
): Promise<{ rewrapped: number }> {
  const before = (await readState(db, tenantId)).row;
  const row =
    next.provider === "byok"
      ? { provider: "byok", byok: next.byok, byokTokenEnc: await sealByokToken(tenantId, next.token) }
      : { provider: "local", byok: null, byokTokenEnc: null };
  const p = await providerFor(tenantId, row);
  if (!p) throw new Error("No master key is configured");
  const probe = randomBytes(32);
  const w = await p.wrap(tenantId, "kprobe", probe);
  const back = await p.unwrap(tenantId, "kprobe", w.wrapped, w.ref);
  if (!back.equals(probe)) throw new Error("The key service did not give back the test key");
  if (before?.provider === "byok") previousByok.set(tenantId, before);
  try {
    await db.transaction(async (tx) => {
      await setTenant(tx, tenantId);
      await tx
        .update(contentEncryption)
        .set({ ...row, updatedAt: new Date() })
        .where(eq(contentEncryption.tenantId, tenantId));
    });
    forgetKeyring(tenantId);
    return await rotateKek(db, tenantId, { newVersion: false });
  } finally {
    previousByok.delete(tenantId);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Loading

async function setTenant(tx: Tx, tenantId: string) {
  await tx.execute(sql`select set_config('app.tenant_id', ${tenantId}, true)`);
}

type SettingRow = typeof contentEncryption.$inferSelect;
type KeyRow = typeof contentKeys.$inferSelect;

async function readState(db: Db, tenantId: string): Promise<{ row: SettingRow | undefined; keys: KeyRow[] }> {
  return db.transaction(async (tx) => {
    await setTenant(tx, tenantId);
    let [row] = await tx.select().from(contentEncryption).where(eq(contentEncryption.tenantId, tenantId));
    if (!row) {
      // First use by a workspace with no setting: the install's default (on). Only for a real workspace.
      await tx.execute(sql`insert into content_encryption (tenant_id, enabled, provider)
        select ${tenantId}, ${encryptionOnByDefault()}, 'local' where exists (select 1 from organization where id = ${tenantId})
        on conflict do nothing`);
      [row] = await tx.select().from(contentEncryption).where(eq(contentEncryption.tenantId, tenantId));
    }
    const keys = await tx
      .select()
      .from(contentKeys)
      .where(and(eq(contentKeys.tenantId, tenantId), inArray(contentKeys.status, ["active", "retiring"])));
    return { row, keys };
  });
}

/** Make the workspace's first (or next) data key, wrapped by its KEK. Returns the new key's id. */
export async function createDataKey(db: Db, tenantId: string, opts: { replaceActive?: boolean } = {}): Promise<string> {
  const { row } = await readState(db, tenantId);
  const p = await providerFor(tenantId, row);
  if (!p) throw new Error("No master key is configured: set APP_SECRET or CONTENT_MASTER_KEY");
  const id = newKeyId();
  const dek = randomBytes(32);
  const { wrapped, ref } = await p.wrap(tenantId, id, dek);
  const made = await db.transaction(async (tx) => {
    await setTenant(tx, tenantId);
    if (opts.replaceActive)
      await tx
        .update(contentKeys)
        .set({ status: "retiring", retiredAt: new Date() })
        .where(
          and(eq(contentKeys.tenantId, tenantId), eq(contentKeys.scope, "workspace"), eq(contentKeys.status, "active")),
        );
    const r =
      await tx.execute(sql`insert into content_keys (id, tenant_id, scope, status, wrapped, kek_provider, kek_ref)
      values (${id}, ${tenantId}, 'workspace', 'active', ${wrapped}, ${p.id}, ${ref})
      on conflict (tenant_id, scope) where status = 'active' do nothing returning id`);
    return r.rows.length > 0;
  });
  forgetKeyring(tenantId);
  if (!made) {
    // Another process made the first key at the same moment: use that one.
    const { keys } = await readState(db, tenantId);
    return keys.find((k) => k.status === "active")!.id;
  }
  return id;
}

async function load(db: Db, tenantId: string): Promise<{ kr: Keyring | null; ttlMs: number }> {
  const r = await loadKeys(db, tenantId);
  const kind =
    r.provider === "local"
      ? (process.env.CONTENT_KEK ?? (process.env.CONTENT_KEK_PLUGIN ? "plugin" : "local"))
      : r.provider;
  return { kr: r.kr, ttlMs: cacheMs(kind) };
}

async function loadKeys(db: Db, tenantId: string): Promise<{ kr: Keyring | null; provider: string }> {
  let { row, keys } = await readState(db, tenantId);
  if (!row) return { kr: null, provider: "local" }; // not a workspace (or no such tenant)
  // CONTENT_ENCRYPTION=off: new content is stored plain, but what is already encrypted still opens.
  const enabled = row.enabled && !contentEncryptionOff();
  if (enabled && !keys.some((k) => k.status === "active")) {
    const installP = await providerFor(tenantId, row).catch(() => null);
    if (!installP) {
      if (!state.warned) {
        state.warned = true;
        log.warn("content encryption is on but no master key is configured; content is stored unencrypted", {
          tenant_id: SYSTEM_TENANT,
        });
      }
      return { kr: null, provider: row.provider };
    }
    await createDataKey(db, tenantId);
    ({ row, keys } = await readState(db, tenantId));
  }
  const map = new Map<string, Buffer>();
  let active: Keyring["active"] = null;
  for (const k of keys) {
    if (!k.wrapped) continue;
    const p = await providerForKey(tenantId, k.kekProvider, row);
    if (!p) throw new Error("This workspace's content is encrypted but no master key is configured");
    const dek = await p.unwrap(tenantId, k.id, k.wrapped, k.kekRef);
    map.set(k.id, dek);
    if (k.status === "active") active = { id: k.id, key: dek };
  }
  return { kr: { tenantId, enabled, active, keys: map }, provider: row?.provider ?? "local" };
}

/** The workspace's keyring (cached). null when there is no such workspace. */
export async function loadKeyring(db: Db, tenantId: string): Promise<Keyring | null> {
  if (!tenantId || tenantId === SYSTEM_TENANT) return null;
  const c = state.cache.get(tenantId);
  if (c && Date.now() - c.at < c.ttlMs) return c.kr;
  let p = state.inflight.get(tenantId);
  if (!p) {
    p = load(db, tenantId)
      .then(({ kr, ttlMs }) => {
        state.cache.set(tenantId, { kr, at: Date.now(), ttlMs });
        return kr;
      })
      .finally(() => state.inflight.delete(tenantId));
    state.inflight.set(tenantId, p);
  }
  return p;
}

/** Called by getDb(): storage and the search index load keyrings through the process's database. */
/** The first database a process opens loads keyrings for file storage and search, unless one was set already. */
export function useDbForKeyringsIfUnset(db: Db): void {
  if (!state.db) useDbForKeyrings(db);
}

export function useDbForKeyrings(db: Db): void {
  state.db = db;
  registerKeyringLoader((tenantId) => (state.db ? loadKeyring(state.db, tenantId) : Promise.resolve(null)));
}

// ---------------------------------------------------------------------------------------------------------------
// Status, rotation, shredding

export interface KeyStatus {
  enabled: boolean;
  provider: string;
  where: string;
  byok: ByokConfig | null;
  activeKey: { id: string; createdAt: string; kekRef: string } | null;
  retiringKeys: number;
  kekRotatedAt: string | null;
  dekRotatedAt: string | null;
  encryptedAt: string | null;
  /** Data from before encryption was on is still stored unencrypted. */
  migratePending: boolean;
  job: SettingRow["job"];
}

export async function keyStatus(db: Db, tenantId: string): Promise<KeyStatus> {
  const { row, keys } = await readState(db, tenantId);
  const p = await providerFor(tenantId, row).catch(() => null);
  const a = keys.find((k) => k.status === "active");
  return {
    enabled: !!row?.enabled,
    provider: row?.provider ?? "local",
    where: p?.describe() ?? "No master key is configured on this server",
    byok: row?.byok ?? null,
    activeKey: a ? { id: a.id, createdAt: a.createdAt.toISOString(), kekRef: a.kekRef } : null,
    retiringKeys: keys.filter((k) => k.status === "retiring").length,
    kekRotatedAt: row?.kekRotatedAt?.toISOString() ?? null,
    dekRotatedAt: row?.dekRotatedAt?.toISOString() ?? null,
    encryptedAt: row?.encryptedAt?.toISOString() ?? null,
    migratePending: !!row?.migratePending,
    job: row?.job ?? null,
  };
}

/**
 * Rotate the KEK: a new KEK version, then every data key of the workspace re-wrapped under it. Cheap (a few small
 * writes, no content touched). The old KEK version is forgotten once nothing uses it.
 */
export async function rotateKek(
  db: Db,
  tenantId: string,
  opts: { newVersion?: boolean } = {},
): Promise<{ rewrapped: number }> {
  const { row, keys } = await readState(db, tenantId);
  const p = await providerFor(tenantId, row);
  if (!p) throw new Error("No master key is configured");
  if (opts.newVersion !== false) await p.rotate(tenantId);
  const done: { id: string; wrapped: string; ref: string }[] = [];
  for (const k of keys) {
    if (!k.wrapped) continue;
    const src = await providerForKey(tenantId, k.kekProvider, row);
    if (!src) continue;
    // A key wrapped by another provider (the install KEK before the workspace's own key) moves to the current one.
    const r =
      src.id === p.id
        ? await p.rewrap(tenantId, k.id, k.wrapped, k.kekRef)
        : await p.wrap(tenantId, k.id, await src.unwrap(tenantId, k.id, k.wrapped, k.kekRef));
    done.push({ id: k.id, ...r });
  }
  await db.transaction(async (tx) => {
    await setTenant(tx, tenantId);
    for (const d of done)
      await tx
        .update(contentKeys)
        .set({ wrapped: d.wrapped, kekRef: d.ref, kekProvider: p.id, rewrappedAt: new Date() })
        .where(and(eq(contentKeys.tenantId, tenantId), eq(contentKeys.id, d.id)));
    await tx
      .update(contentEncryption)
      .set({ kekRotatedAt: new Date(), updatedAt: new Date() })
      .where(eq(contentEncryption.tenantId, tenantId));
  });
  await p.prune?.(
    tenantId,
    done.map((d) => d.ref),
  );
  forgetKeyring(tenantId);
  return { rewrapped: done.length };
}

/** Erase retired data keys (after a rotation re-encrypted everything): their content is unreadable from then on. */
export async function destroyRetiringKeys(db: Db, tenantId: string): Promise<number> {
  const n = await db.transaction(async (tx) => {
    await setTenant(tx, tenantId);
    const r = await tx
      .update(contentKeys)
      .set({ status: "destroyed", wrapped: null, destroyedAt: new Date() })
      .where(and(eq(contentKeys.tenantId, tenantId), eq(contentKeys.status, "retiring")))
      .returning({ id: contentKeys.id });
    return r.length;
  });
  forgetKeyring(tenantId);
  return n;
}

/**
 * Crypto-shredding: destroy the workspace's KEK (its key file, or its Vault key) and erase its wrapped data keys.
 * After this, nothing of the workspace opens again: not the live rows, not a database dump, not an old backup made
 * with the same server (they hold only wrapped keys). Called when a workspace is deleted.
 */
export async function shredWorkspace(db: Db, tenantId: string): Promise<void> {
  const { row } = await readState(db, tenantId).catch(() => ({ row: undefined }));
  const p = await providerFor(tenantId, row).catch(() => null);
  const install = await installProvider().catch(() => null);
  for (const x of [p, install])
    await x
      ?.destroy(tenantId)
      .catch((e) => log.warn("key destroy failed", { tenant_id: tenantId, error: (e as Error).message }));
  await db
    .transaction(async (tx) => {
      await setTenant(tx, tenantId);
      await tx
        .update(contentKeys)
        .set({ status: "destroyed", wrapped: null, destroyedAt: new Date() })
        .where(eq(contentKeys.tenantId, tenantId));
    })
    .catch(() => {});
  forgetKeyring(tenantId);
}

/** A short fingerprint of a key id, for the activity log (never the key). */
export function keyLabel(id: string): string {
  return `${id.slice(0, 5)}…${createHash("sha256").update(id).digest("hex").slice(0, 4)}`;
}

/**
 * The workspace's key-store file (local KEK), for its encrypted backup (Admin → Backups): with it, the backup's admins
 * can restore onto a server that has the same master key even if this server's key store is lost. null when the
 * workspace's keys are in Vault or its own key service.
 */
export async function keyStoreFile(tenantId: string): Promise<Buffer | null> {
  const p = await installProvider().catch(() => null);
  if (!(p instanceof LocalKek)) return null;
  const s = await p.readSeeds(tenantId);
  return s ? Buffer.from(JSON.stringify(s), "utf8") : null;
}
