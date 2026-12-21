import {
  argon2Sync,
  constants as C,
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  pbkdf2Sync,
  privateDecrypt,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

/**
 * Bitwarden / Vaultwarden as a password source for agent computers (on-prem only). Our own small client of the
 * server's REST API, written from the published protocol: no Bitwarden SDK or CLI is linked or bundled (the CLI is
 * GPL-3.0 and the SDK is not OSI-licensed). Only Node's built-in crypto.
 *
 * One fetch, start to end, every time (nothing is cached between sign-ins):
 *   1. POST {identity}/connect/token, grant_type=client_credentials with the account's personal API key
 *      (client_id "user.<uuid>" + client_secret). The answer carries the encrypted user key and the KDF settings.
 *   2. GET {api}/accounts/profile for the email (the KDF salt) and organisation keys.
 *   3. Master key = PBKDF2-SHA256 or Argon2id of the master password; stretched with HKDF-Expand ("enc", "mac").
 *   4. User key = decrypt(Key); the item = GET {api}/ciphers/{id}; username and password decrypted with the item key,
 *      the organisation key or the user key. Keys and the master password stay in this call's memory only.
 *
 * Encrypted strings are "2.<iv>|<ciphertext>|<mac>" (AES-256-CBC + HMAC-SHA256) and "4.<data>" (RSA-OAEP-SHA1, for
 * organisation keys). The encrypt helpers below exist for the tests, which fill a local Vaultwarden.
 */

export interface BitwardenSource {
  kind: "bitwarden";
  /** https://vault.example.org (self-hosted Bitwarden or Vaultwarden) or https://vault.bitwarden.com / .eu */
  serverUrl: string;
  clientId: string;
  clientSecret: string;
  masterPassword: string;
}

export interface SymKey {
  enc: Buffer;
  mac: Buffer;
}

const b64 = (b: Buffer) => b.toString("base64");
const unb64 = (s: string) => Buffer.from(s, "base64");

/** The API and identity addresses of a server. Bitwarden's cloud splits them across hosts. */
export function endpoints(serverUrl: string): { api: string; identity: string } {
  const u = new URL(serverUrl);
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("The address must start with https://");
  const cloud = /^(vault\.)?bitwarden\.(com|eu)$/.exec(u.hostname);
  if (cloud) return { api: `https://api.bitwarden.${cloud[2]}`, identity: `https://identity.bitwarden.${cloud[2]}` };
  const base = `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
  return { api: `${base}/api`, identity: `${base}/identity` };
}

export interface Kdf {
  kdf: number;
  iterations: number;
  memory?: number | null;
  parallelism?: number | null;
}

export function masterKey(password: string, email: string, k: Kdf): Buffer {
  const salt = email.trim().toLowerCase();
  if (k.kdf === 0) return pbkdf2Sync(password, salt, k.iterations, 32, "sha256");
  if (k.kdf === 1)
    return argon2Sync("argon2id", {
      message: Buffer.from(password),
      nonce: createHash("sha256").update(salt).digest(),
      passes: k.iterations,
      memory: (k.memory ?? 64) * 1024,
      parallelism: k.parallelism ?? 4,
      tagLength: 32,
    });
  throw new Error(`Unknown key derivation ${k.kdf}`);
}

/** HKDF-Expand (no extract step) of a 32-byte key into the encryption and MAC halves. */
export function stretch(key: Buffer): SymKey {
  const expand = (info: string) =>
    createHmac("sha256", key)
      .update(Buffer.concat([Buffer.from(info), Buffer.from([1])]))
      .digest();
  return { enc: expand("enc"), mac: expand("mac") };
}

export const symKey = (b: Buffer): SymKey => {
  if (b.length !== 64) throw new Error("Unexpected key length");
  return { enc: b.subarray(0, 32), mac: b.subarray(32, 64) };
};

/** The hash a client sends instead of the master password (registration and the tests' sign-in). */
export const masterPasswordHash = (mk: Buffer, password: string) => b64(pbkdf2Sync(mk, password, 1, 32, "sha256"));

export function decrypt(enc: string, key: SymKey): Buffer {
  const m = /^2\.([^|]+)\|([^|]+)\|([^|]+)$/.exec(enc ?? "");
  if (!m) throw new Error("Unsupported encrypted value");
  const iv = unb64(m[1]!);
  const ct = unb64(m[2]!);
  const mac = createHmac("sha256", key.mac)
    .update(Buffer.concat([iv, ct]))
    .digest();
  const want = unb64(m[3]!);
  if (want.length !== mac.length || !timingSafeEqual(want, mac)) throw new Error("The vault data did not check out");
  const d = createDecipheriv("aes-256-cbc", key.enc, iv);
  return Buffer.concat([d.update(ct), d.final()]);
}

export function encrypt(plain: Buffer | string, key: SymKey): string {
  const iv = randomBytes(16);
  const c = createCipheriv("aes-256-cbc", key.enc, iv);
  const ct = Buffer.concat([c.update(typeof plain === "string" ? Buffer.from(plain) : plain), c.final()]);
  const mac = createHmac("sha256", key.mac)
    .update(Buffer.concat([iv, ct]))
    .digest();
  return `2.${b64(iv)}|${b64(ct)}|${b64(mac)}`;
}

function rsaDecrypt(enc: string, privateKeyDer: Buffer): Buffer {
  const m = /^4\.(.+)$/.exec(enc ?? "");
  if (!m) throw new Error("Unsupported organisation key");
  return privateDecrypt(
    { key: privateKeyDer, format: "der", type: "pkcs8", padding: C.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha1" },
    unb64(m[1]!),
  );
}

/** Case-insensitive field read: Vaultwarden and Bitwarden answer in camelCase or PascalCase depending on version. */
function pick(o: unknown, name: string): any {
  if (!o || typeof o !== "object") return undefined;
  const k = Object.keys(o).find((x) => x.toLowerCase() === name.toLowerCase());
  return k === undefined ? undefined : (o as Record<string, unknown>)[k];
}

type Fetch = typeof fetch;

async function call(f: Fetch, url: string, init: RequestInit, what: string): Promise<any> {
  const r = await f(url, { ...init, redirect: "error", signal: AbortSignal.timeout(20_000) });
  const t = await r.text();
  if (!r.ok) {
    // never echo the server's answer: an error page could quote what we sent
    throw new Error(`${what} failed (${r.status})`);
  }
  try {
    return JSON.parse(t);
  } catch {
    throw new Error(`${what}: the answer was not JSON`);
  }
}

export interface FetchedLogin {
  username: string;
  password: string;
}

/** Fetches one login item's username and password, just in time. */
export async function bitwardenLogin(src: BitwardenSource, itemId: string, f: Fetch = fetch): Promise<FetchedLogin> {
  if (!/^[0-9a-f-]{36}$/i.test(itemId)) throw new Error("The Bitwarden item id is a UUID");
  const ep = endpoints(src.serverUrl);
  // one stable "device" per API key (a UUID from its hash), not a new device on every sign-in
  const h = createHash("sha256").update(`inferazo:${src.clientId}`).digest("hex");
  const deviceId = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
  const tok = await call(
    f,
    `${ep.identity}/connect/token`,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        scope: "api",
        client_id: src.clientId,
        client_secret: src.clientSecret,
        deviceType: "21",
        deviceIdentifier: deviceId,
        deviceName: "Inferazo",
      }).toString(),
    },
    "Bitwarden sign-in",
  );
  const access = String(pick(tok, "access_token") ?? "");
  if (!access) throw new Error("Bitwarden sign-in: no access token");
  const auth = { authorization: `Bearer ${access}`, accept: "application/json" };
  const profile = await call(f, `${ep.api}/accounts/profile`, { headers: auth }, "Bitwarden profile");
  const email = String(pick(profile, "email") ?? "");
  const kdf: Kdf = {
    kdf: Number(pick(tok, "Kdf") ?? 0),
    iterations: Number(pick(tok, "KdfIterations") ?? 600000),
    memory: pick(tok, "KdfMemory"),
    parallelism: pick(tok, "KdfParallelism"),
  };
  const stretched = stretch(masterKey(src.masterPassword, email, kdf));
  let userKey: SymKey;
  try {
    userKey = symKey(decrypt(String(pick(tok, "Key") ?? ""), stretched));
  } catch {
    throw new Error("Bitwarden: the master password did not open the vault");
  }
  const cipher = await call(f, `${ep.api}/ciphers/${encodeURIComponent(itemId)}`, { headers: auth }, "Bitwarden item");
  let key = userKey;
  const orgId = pick(cipher, "organizationId");
  if (orgId) {
    const org = (pick(profile, "organizations") ?? []).find((o: unknown) => pick(o, "id") === orgId);
    const priv = pick(tok, "PrivateKey") ?? pick(profile, "privateKey");
    if (!org || !priv) throw new Error("Bitwarden: no key for the item's organisation");
    key = symKey(rsaDecrypt(String(pick(org, "key")), decrypt(String(priv), userKey)));
  }
  const itemKey = pick(cipher, "key");
  if (itemKey) key = symKey(decrypt(String(itemKey), key));
  const login = pick(cipher, "login");
  if (!login) throw new Error("Bitwarden: that item is not a login");
  const dec = (v: unknown) => (v ? decrypt(String(v), key).toString("utf8") : "");
  const password = dec(pick(login, "password"));
  if (!password) throw new Error("Bitwarden: that item has no password");
  return { username: dec(pick(login, "username")), password };
}
