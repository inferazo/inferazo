import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { chown, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { assertSafeId } from "@inferazo/core";

/**
 * Key-encryption keys (docs/security/encryption-at-rest.md "Key hierarchy"). A KEK wraps a workspace's data keys; it
 * never leaves its provider except, for "local", as derived bytes in memory.
 *
 * - local (default): KEK = HKDF(server master key, workspace seed). The master key comes from CONTENT_MASTER_KEY or
 *   CONTENT_MASTER_KEY_FILE (32 bytes, base64), else is derived from APP_SECRET. The per-workspace seed lives in the
 *   key store (CONTENT_KEY_STORE_DIR, default next to STORAGE_DIR: /data/keys), outside the database and its dumps:
 *   deleting the seed file is what shreds a workspace (its wrapped keys in old dumps can no longer be opened).
 * - vault: a HashiCorp Vault or OpenBao Transit key per workspace on the install's own Vault (CONTENT_KEK=vault,
 *   VAULT_ADDR, VAULT_TOKEN or VAULT_TOKEN_FILE, VAULT_TRANSIT_MOUNT, VAULT_KEY_PREFIX, VAULT_NAMESPACE).
 * - byok: the workspace's own Transit key on its own Vault/OpenBao (hosted Team plan, or any workspace on an install):
 *   every unwrap is a call to it, so revoking the token there stops this server reading the workspace's content
 *   within the key cache time (CONTENT_KEY_CACHE_SECONDS, 60 by default for vault and byok).
 * - plugin: CONTENT_KEK_PLUGIN=/path/to/module.mjs whose default export makes a KekProvider (AWS KMS, Google Cloud
 *   KMS, a PKCS#11 HSM or KMIP server through its own client). See the doc for a sketch.
 */
export interface KekProvider {
  /** local | vault | byok | plugin:<name> */
  readonly id: string;
  wrap(tenantId: string, keyId: string, dek: Buffer): Promise<{ wrapped: string; ref: string }>;
  unwrap(tenantId: string, keyId: string, wrapped: string, ref: string): Promise<Buffer>;
  /** Make a new KEK version for the workspace; existing wrapped keys still open until rewrapped. */
  rotate(tenantId: string): Promise<void>;
  /** Re-wrap a data key under the newest KEK version (Vault's rewrap never shows the key; others unwrap and wrap). */
  rewrap(tenantId: string, keyId: string, wrapped: string, ref: string): Promise<{ wrapped: string; ref: string }>;
  /** After every key was rewrapped: forget KEK versions nothing uses any more (local), or nothing. */
  prune?(tenantId: string, refsInUse: string[]): Promise<void>;
  /** Crypto-shredding: destroy the workspace's KEK so no wrapped key of it (in a dump or backup) opens again. */
  destroy(tenantId: string): Promise<void>;
  /** For the admin page: where the key is, in plain words. */
  describe(): string;
}

type Env = Record<string, string | undefined>;

function b64Key(v: string, what: string): Buffer {
  const k = Buffer.from(v.trim(), "base64");
  if (k.length !== 32) throw new Error(`${what} must be 32 bytes, base64-encoded (openssl rand -base64 32)`);
  return k;
}

/** The server's master key, or null when none is configured (then nothing is encrypted; a warning is logged). */
export async function masterKey(env: Env = process.env): Promise<Buffer | null> {
  if (env.CONTENT_MASTER_KEY) return b64Key(env.CONTENT_MASTER_KEY, "CONTENT_MASTER_KEY");
  if (env.CONTENT_MASTER_KEY_FILE)
    return b64Key(await readFile(env.CONTENT_MASTER_KEY_FILE, "utf8"), "CONTENT_MASTER_KEY_FILE");
  if (env.APP_SECRET) return Buffer.from(hkdfSync("sha256", env.APP_SECRET, "inferazo-content", "master-v1", 32));
  return null;
}

export function keyStoreDir(env: Env = process.env): string {
  if (env.CONTENT_KEY_STORE_DIR) return path.resolve(env.CONTENT_KEY_STORE_DIR);
  return path.resolve(env.STORAGE_DIR ?? "./.data/files", "..", "keys");
}

function gcm(key: Buffer, plain: Buffer, aad: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(aad, "utf8"));
  const enc = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, enc, c.getAuthTag()]).toString("base64url");
}

function ungcm(key: Buffer, blob: string, aad: string): Buffer {
  const raw = Buffer.from(blob, "base64url");
  const d = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  d.setAAD(Buffer.from(aad, "utf8"));
  d.setAuthTag(raw.subarray(raw.length - 16));
  return Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]);
}

// ---------------------------------------------------------------------------------------------------------------
// local

interface SeedFile {
  tenant: string;
  current: number;
  versions: Record<string, string>;
}

export class LocalKek implements KekProvider {
  readonly id = "local";
  constructor(
    private readonly master: Buffer,
    private readonly dir: string,
  ) {}

  describe() {
    return "This server's master key, with a key file for this workspace in the server's key store";
  }

  private file(tenantId: string) {
    assertSafeId("tenant id", tenantId);
    return path.join(this.dir, `${tenantId}.json`);
  }

  async readSeeds(tenantId: string): Promise<SeedFile | null> {
    try {
      const s = JSON.parse(await readFile(this.file(tenantId), "utf8")) as SeedFile;
      if (s.tenant !== tenantId) throw new Error("The key file belongs to another workspace");
      return s;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }

  private async writeSeeds(s: SeedFile, exclusive = false) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const f = this.file(s.tenant);
    const body = `${JSON.stringify(s)}\n`;
    if (exclusive) {
      await writeFile(f, body, { flag: "wx", mode: 0o600 });
      await this.ownLikeDir(f);
      return;
    }
    const tmp = `${f}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmp, body, { mode: 0o600 });
    await this.ownLikeDir(tmp);
    await rename(tmp, f);
  }

  /** The worker runs as root and the web app as node: a key file the worker makes is given to the folder's owner. */
  private async ownLikeDir(f: string) {
    if (process.getuid?.() !== 0) return;
    const d = await stat(this.dir);
    await chown(f, d.uid, d.gid);
  }

  /** The seed file, made on first use (two processes making it at once: the first wins, the other reads it). */
  private async seeds(tenantId: string, create: boolean): Promise<SeedFile> {
    const have = await this.readSeeds(tenantId);
    if (have) return have;
    if (!create)
      throw new Error(
        `This workspace's key file is missing from the key store (${this.dir}): restore it from the key store backup`,
      );
    const s: SeedFile = { tenant: tenantId, current: 1, versions: { "1": randomBytes(32).toString("base64") } };
    try {
      await this.writeSeeds(s, true);
      return s;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return (await this.readSeeds(tenantId))!;
      throw e;
    }
  }

  private kek(tenantId: string, seed: string, v: number): Buffer {
    return Buffer.from(
      hkdfSync("sha256", this.master, Buffer.from(seed, "base64"), `inferazo-kek-v1|${tenantId}|${v}`, 32),
    );
  }

  async wrap(tenantId: string, keyId: string, dek: Buffer) {
    const s = await this.seeds(tenantId, true);
    const v = s.current;
    const wrapped = `l1:${v}:${gcm(this.kek(tenantId, s.versions[String(v)]!, v), dek, `kek|${tenantId}|${keyId}|${v}`)}`;
    return { wrapped, ref: `local:v${v}` };
  }

  async unwrap(tenantId: string, keyId: string, wrapped: string, _ref?: string) {
    const [tag, vs, blob] = wrapped.split(":");
    if (tag !== "l1" || !vs || !blob) throw new Error("Unknown wrapped key format");
    const s = await this.seeds(tenantId, false);
    const seed = s.versions[vs];
    if (!seed) throw new Error(`Key-encryption key version ${vs} is not in this workspace's key file`);
    try {
      return ungcm(this.kek(tenantId, seed, Number(vs)), blob, `kek|${tenantId}|${keyId}|${vs}`);
    } catch {
      throw new Error("A data key did not unwrap: the master key or the key file is not the one it was made with");
    }
  }

  async rotate(tenantId: string) {
    const s = await this.seeds(tenantId, true);
    const next = Math.max(...Object.keys(s.versions).map(Number)) + 1;
    s.versions[String(next)] = randomBytes(32).toString("base64");
    s.current = next;
    await this.writeSeeds(s);
  }

  async rewrap(tenantId: string, keyId: string, wrapped: string, _ref: string) {
    return this.wrap(tenantId, keyId, await this.unwrap(tenantId, keyId, wrapped));
  }

  async prune(tenantId: string, refsInUse: string[]) {
    const s = await this.seeds(tenantId, false);
    const keep = new Set(refsInUse.map((r) => r.replace(/^local:v/, "")));
    keep.add(String(s.current));
    for (const v of Object.keys(s.versions)) if (!keep.has(v)) delete s.versions[v];
    await this.writeSeeds(s);
  }

  async destroy(tenantId: string) {
    await rm(this.file(tenantId), { force: true });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// vault / OpenBao Transit

export interface VaultTransitOptions {
  addr: string;
  token: string;
  mount?: string;
  namespace?: string | null;
  /** One key per workspace named <prefix>-<tenant id> (install-wide Vault), or */
  keyPrefix?: string;
  /** one fixed key the workspace owns (BYOK). */
  keyName?: string;
  /** byok: never create or delete the customer's key. */
  customerOwned?: boolean;
  fetchImpl?: typeof fetch;
}

export class VaultTransitKek implements KekProvider {
  readonly id: string;
  private readonly mount: string;
  private readonly made = new Set<string>();
  constructor(private readonly o: VaultTransitOptions) {
    this.id = o.customerOwned ? "byok" : "vault";
    this.mount = (o.mount ?? "transit").replace(/^\/+|\/+$/g, "");
    if (!/^https?:\/\//.test(o.addr)) throw new Error("The Vault address must start with http:// or https://");
  }

  describe() {
    return this.o.customerOwned
      ? `Your own key: Transit key "${this.o.keyName}" on ${new URL(this.o.addr).host}`
      : `Vault/OpenBao Transit on ${new URL(this.o.addr).host} (mount "${this.mount}")`;
  }

  keyName(tenantId: string): string {
    if (this.o.keyName) return this.o.keyName;
    assertSafeId("tenant id", tenantId);
    return `${this.o.keyPrefix ?? "inferazo"}-${tenantId}`;
  }

  private async call<T>(method: string, p: string, body?: unknown): Promise<T> {
    const f = this.o.fetchImpl ?? fetch;
    const headers: Record<string, string> = { "X-Vault-Token": this.o.token, "Content-Type": "application/json" };
    if (this.o.namespace) headers["X-Vault-Namespace"] = this.o.namespace;
    const res = await f(`${this.o.addr.replace(/\/+$/, "")}/v1/${this.mount}/${p}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      // A redirect could point the token at another host: never follow one.
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      throw new Error(`The key service answered ${res.status} for ${p.split("/")[0]}: ${t.slice(0, 200)}`);
    }
    return (res.status === 204 ? {} : await res.json()) as T;
  }

  private async ensureKey(tenantId: string) {
    const name = this.keyName(tenantId);
    if (this.o.customerOwned || this.made.has(name)) return name;
    // Creating a key that exists is a no-op in Transit.
    await this.call("POST", `keys/${encodeURIComponent(name)}`, { type: "aes256-gcm96" });
    this.made.add(name);
    return name;
  }

  private ref(name: string, ciphertext: string) {
    const v = /^vault:v(\d+):/.exec(ciphertext)?.[1] ?? "?";
    return `${this.id}:${name}:${v}`;
  }

  async wrap(tenantId: string, _keyId: string, dek: Buffer) {
    const name = await this.ensureKey(tenantId);
    const r = await this.call<{ data: { ciphertext: string } }>("POST", `encrypt/${encodeURIComponent(name)}`, {
      plaintext: dek.toString("base64"),
    });
    return { wrapped: r.data.ciphertext, ref: this.ref(name, r.data.ciphertext) };
  }

  async unwrap(tenantId: string, _keyId: string, wrapped: string, _ref?: string) {
    const name = this.keyName(tenantId);
    const r = await this.call<{ data: { plaintext: string } }>("POST", `decrypt/${encodeURIComponent(name)}`, {
      ciphertext: wrapped,
    });
    const k = Buffer.from(r.data.plaintext, "base64");
    if (k.length !== 32) throw new Error("The key service returned a data key of the wrong size");
    return k;
  }

  async rotate(tenantId: string) {
    // A customer's own key is rotated by them, in their Vault; "Rotate now" then re-wraps under its newest version.
    if (this.o.customerOwned) return;
    const name = await this.ensureKey(tenantId);
    await this.call("POST", `keys/${encodeURIComponent(name)}/rotate`, {});
  }

  async rewrap(tenantId: string, _keyId: string, wrapped: string, _ref?: string) {
    const name = this.keyName(tenantId);
    const r = await this.call<{ data: { ciphertext: string } }>("POST", `rewrap/${encodeURIComponent(name)}`, {
      ciphertext: wrapped,
    });
    return { wrapped: r.data.ciphertext, ref: this.ref(name, r.data.ciphertext) };
  }

  async destroy(tenantId: string) {
    // A customer's own key is theirs to delete; this server only forgets the wrapped copies (content_keys rows).
    if (this.o.customerOwned) return;
    const name = this.keyName(tenantId);
    await this.call("POST", `keys/${encodeURIComponent(name)}/config`, { deletion_allowed: true });
    await this.call("DELETE", `keys/${encodeURIComponent(name)}`);
    this.made.delete(name);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// plugin

export async function loadKekPlugin(file: string, env: Env): Promise<KekProvider> {
  const mod = (await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ path.resolve(file))) as {
    default?: (env: Env) => KekProvider | Promise<KekProvider>;
  };
  if (typeof mod.default !== "function") throw new Error(`${file} must export a default function that makes a KEK`);
  const p = await mod.default(env);
  if (!p.id.startsWith("plugin:")) throw new Error(`A KEK plugin's id must start with "plugin:" (got ${p.id})`);
  return p;
}
