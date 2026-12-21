import { AsyncLocalStorage } from "node:async_hooks";
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";

/**
 * Content encryption at rest (docs/security/encryption-at-rest.md): the primitives every storage path shares.
 *
 * - A workspace has data keys (DEKs, 32 random bytes). Exactly one is active for new writes; older ones stay readable
 *   until a rotation has re-encrypted everything under them. The DEKs are wrapped by a key-encryption key (KEK) and
 *   unwrapped in memory only (packages/db/src/encryption).
 * - A Keyring is one workspace's unwrapped DEKs. withTenant() puts the workspace's keyring in an AsyncLocalStorage
 *   for the transaction, so the sealed database columns (packages/db/src/encryption/columns.ts) encrypt and decrypt
 *   on their own. File storage and the vector index ask the registered loader for it (contentKeyring()).
 * - Every value is AES-256-GCM with a fresh random 96-bit nonce and additional data that binds it to its workspace and
 *   to where it belongs (a column, a storage key, a vector point id). A value copied into another workspace, column,
 *   file or point fails to decrypt.
 */

export interface Keyring {
  tenantId: string;
  /** Encrypt new writes. Off: new writes are stored as they are; existing sealed values still open. */
  enabled: boolean;
  /** The data key new writes use; null when the workspace has no key yet (encryption never turned on). */
  active: { id: string; key: Buffer } | null;
  /** Every readable data key by id (the active one included). */
  keys: Map<string, Buffer>;
}

/** A sealed value names a key the keyring doesn't have: withTenant() reloads the keyring once and retries. */
export class KeyMissError extends Error {
  constructor(
    readonly tenantId: string,
    readonly keyId: string,
  ) {
    super(`This workspace's data key ${keyId} is not available (rotated, destroyed or not loaded)`);
    this.name = "KeyMissError";
  }
}

const SAFE_KID = /^[a-z0-9]{4,32}$/;

export function newKeyId(): string {
  return `k${randomBytes(6).toString("hex")}`;
}

// ---------------------------------------------------------------------------------------------------------------
// The keyring of the work in progress (one transaction of withTenant), and the loader for everything else.

const ALS_KEY = Symbol.for("inferazo.contentKeyring");
const LOADER_KEY = Symbol.for("inferazo.contentKeyLoader");
const g = globalThis as unknown as {
  [ALS_KEY]?: AsyncLocalStorage<Keyring | null>;
  [LOADER_KEY]?: (tenantId: string) => Promise<Keyring | null>;
};
// One store per process, even when the module is bundled twice (Next.js server chunks).
const als: AsyncLocalStorage<Keyring | null> = g[ALS_KEY] ?? new AsyncLocalStorage<Keyring | null>();
g[ALS_KEY] = als;

export function currentKeyring(): Keyring | undefined {
  return als.getStore() ?? undefined;
}

/**
 * Runs fn with kr as the current keyring (null: none, even inside another workspace's transaction). Await what fn
 * returns inside fn: a lazy query builder returned unawaited would run after the keyring's scope has ended.
 */
export function runWithKeyring<T>(kr: Keyring | null, fn: () => T): T {
  return als.run(kr, fn);
}

/** packages/db registers how a workspace's keyring is loaded (from its wrapped keys); storage and search call it. */
export function registerKeyringLoader(fn: (tenantId: string) => Promise<Keyring | null>): void {
  g[LOADER_KEY] = fn;
}

/** The workspace's keyring: the one of the current transaction when it is that workspace's, else the loader's. */
export async function contentKeyring(tenantId: string): Promise<Keyring | null> {
  const cur = als.getStore();
  if (cur && cur.tenantId === tenantId) return cur;
  const load = g[LOADER_KEY];
  return load ? load(tenantId) : null;
}

/** Content encryption switched off for the whole install (CONTENT_ENCRYPTION=off): no keyrings at all. */
export function contentEncryptionOff(env: Record<string, string | undefined> = process.env): boolean {
  return env.CONTENT_ENCRYPTION === "off";
}

// ---------------------------------------------------------------------------------------------------------------
// Fields: "e1:<key id>:<base64url(nonce | ciphertext | tag)>"

export const FIELD_PREFIX = "e1:";

export function isSealed(v: unknown): v is string {
  return typeof v === "string" && v.startsWith(FIELD_PREFIX);
}

/** The key id a sealed value was made with, or null for a value stored as it is. */
export function sealedKeyId(v: unknown): string | null {
  if (!isSealed(v)) return null;
  const end = v.indexOf(":", FIELD_PREFIX.length);
  return end > 0 ? v.slice(FIELD_PREFIX.length, end) : null;
}

function fieldAad(tenantId: string, where: string, kid: string): Buffer {
  return Buffer.from(`e1|${tenantId}|${where}|${kid}`, "utf8");
}

/** Encrypt text with a given key. `where` names the place it belongs ("messages.content", "qdrant:<point id>"). */
export function sealWith(tenantId: string, kid: string, key: Buffer, where: string, plain: string): string {
  if (!SAFE_KID.test(kid)) throw new Error("Bad key id");
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(fieldAad(tenantId, where, kid));
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `${FIELD_PREFIX}${kid}:${Buffer.concat([iv, enc, c.getAuthTag()]).toString("base64url")}`;
}

/** Decrypt a sealed value with the keyring (throws KeyMissError when its key isn't there, Error when tampered). */
export function openWith(kr: Keyring, where: string, sealed: string): string {
  const kid = sealedKeyId(sealed);
  if (!kid) throw new Error("Not a sealed value");
  const key = kr.keys.get(kid);
  if (!key) throw new KeyMissError(kr.tenantId, kid);
  const raw = Buffer.from(sealed.slice(FIELD_PREFIX.length + kid.length + 1), "base64url");
  if (raw.length < 28) throw new Error("Sealed value is too short");
  const d = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  d.setAAD(fieldAad(kr.tenantId, where, kid));
  d.setAuthTag(raw.subarray(raw.length - 16));
  try {
    return Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString("utf8");
  } catch {
    throw new Error(`A sealed value in ${where} did not decrypt: it belongs to another workspace or place`);
  }
}

/**
 * Seal text for the keyring's workspace, or return it unchanged when the workspace doesn't encrypt (no keyring, off,
 * or no key). The empty string stays empty, so `= ''` tests in queries keep working (it says nothing but "empty").
 */
export function sealField(kr: Keyring | null | undefined, where: string, plain: string): string {
  if (!kr?.enabled || !kr.active || plain === "") return plain;
  return sealWith(kr.tenantId, kr.active.id, kr.active.key, where, plain);
}

/** Open a value if it is sealed; a value stored as it is (written before encryption was on) comes back unchanged. */
export function openField(kr: Keyring | null | undefined, where: string, v: string): string {
  if (!isSealed(v)) return v;
  if (!kr) throw new Error(`A sealed value in ${where} was read without the workspace's keys`);
  return openWith(kr, where, v);
}

// ---------------------------------------------------------------------------------------------------------------
// Files: "IZE1" | kid length (1 byte) | kid | frames; frame = u32 ciphertext length | nonce (12) | ciphertext | tag (16)
// Each frame's additional data binds the workspace, the storage key, the key id and the frame's byte offset, so a
// frame moved within a file or between files fails. Appends add frames (a chunked upload joined part by part).

export const FILE_MAGIC = Buffer.from("IZE1", "ascii");
export const FRAME_PLAIN_MAX = 4 * 1024 * 1024;
export const FRAME_OVERHEAD = 4 + 12 + 16;

export function fileHeader(kid: string): Buffer {
  if (!SAFE_KID.test(kid)) throw new Error("Bad key id");
  return Buffer.concat([FILE_MAGIC, Buffer.from([kid.length]), Buffer.from(kid, "ascii")]);
}

/** The key id from the start of a file, or null when the file is stored as it is. */
export function parseFileHeader(head: Uint8Array): { kid: string; length: number } | null {
  if (head.length < 5 || !Buffer.from(head.subarray(0, 4)).equals(FILE_MAGIC)) return null;
  const n = head[4]!;
  if (head.length < 5 + n) return null;
  const kid = Buffer.from(head.subarray(5, 5 + n)).toString("ascii");
  return SAFE_KID.test(kid) ? { kid, length: 5 + n } : null;
}

function frameAad(tenantId: string, storageKey: string, kid: string, offset: number): Buffer {
  return Buffer.from(`f1|${tenantId}|${storageKey}|${kid}|${offset}`, "utf8");
}

/** Encrypt bytes as frames that start at byte `offset` of the file (right after the header for a new file). */
export function sealFrames(
  tenantId: string,
  storageKey: string,
  kid: string,
  key: Buffer,
  data: Uint8Array,
  offset: number,
): Buffer {
  const out: Buffer[] = [];
  let at = offset;
  for (let i = 0; i < data.length || (i === 0 && data.length === 0); i += FRAME_PLAIN_MAX) {
    const part = data.subarray(i, Math.min(data.length, i + FRAME_PLAIN_MAX));
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", key, iv);
    c.setAAD(frameAad(tenantId, storageKey, kid, at));
    const enc = Buffer.concat([c.update(part), c.final()]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(enc.length);
    const frame = Buffer.concat([len, iv, enc, c.getAuthTag()]);
    out.push(frame);
    at += frame.length;
    if (data.length === 0) break;
  }
  return Buffer.concat(out);
}

/** Decrypt one frame's body (nonce | ciphertext | tag) that started at `offset`. */
export function openFrame(
  tenantId: string,
  storageKey: string,
  kid: string,
  key: Buffer,
  body: Uint8Array,
  offset: number,
): Buffer {
  const b = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  const d = createDecipheriv("aes-256-gcm", key, b.subarray(0, 12));
  d.setAAD(frameAad(tenantId, storageKey, kid, offset));
  d.setAuthTag(b.subarray(b.length - 16));
  try {
    return Buffer.concat([d.update(b.subarray(12, b.length - 16)), d.final()]);
  } catch {
    throw new Error(`A file did not decrypt (${storageKey}): it belongs to another workspace or was changed`);
  }
}

/** Decrypt a whole sealed file held in memory. */
export function openFileBytes(kr: Keyring, storageKey: string, file: Uint8Array): Buffer {
  const h = parseFileHeader(file);
  if (!h) return Buffer.from(file);
  const key = kr.keys.get(h.kid);
  if (!key) throw new KeyMissError(kr.tenantId, h.kid);
  const parts: Buffer[] = [];
  let at = h.length;
  while (at < file.length) {
    if (at + 4 > file.length) throw new Error(`A file is cut short (${storageKey})`);
    const len = Buffer.from(file.buffer, file.byteOffset + at, 4).readUInt32BE(0);
    const end = at + 4 + 12 + len + 16;
    if (end > file.length) throw new Error(`A file is cut short (${storageKey})`);
    parts.push(openFrame(kr.tenantId, storageKey, h.kid, key, file.subarray(at + 4, end), at));
    at = end;
  }
  return Buffer.concat(parts);
}

/** Encrypt a whole file (header and frames) with the keyring's active key, or return it unchanged when off. */
export function sealFileBytes(kr: Keyring | null | undefined, storageKey: string, data: Uint8Array): Uint8Array {
  if (!kr?.enabled || !kr.active) return data;
  const head = fileHeader(kr.active.id);
  return Buffer.concat([head, sealFrames(kr.tenantId, storageKey, kr.active.id, kr.active.key, data, head.length)]);
}

// ---------------------------------------------------------------------------------------------------------------
// Search over sealed text: a blind index. Every word is cut into its prefixes (2 to 12 letters) and each prefix is
// replaced by a keyed hash (HMAC-SHA256 under a search key derived from the data key, 40 bits kept). The database
// matches hashes it can't read; the app opens the matching rows and checks the words again, which removes the rare
// false match (a hash collision, or a word longer than 12 letters). What it leaks: which rows share a word prefix,
// and how often prefixes repeat (not the words). See docs/security/encryption-at-rest.md "Search".

export const SEARCH_PREFIX_MIN = 2;
export const SEARCH_PREFIX_MAX = 12;
const SEARCH_TOKEN_CAP = 4000;

export function searchWords(text: string): string[] {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= SEARCH_PREFIX_MIN);
}

const searchKeys = new WeakMap<Buffer, Buffer>();
function searchKey(tenantId: string, dek: Buffer): Buffer {
  let k = searchKeys.get(dek);
  if (!k) {
    k = Buffer.from(hkdfSync("sha256", dek, tenantId, "inferazo-search-v1", 32));
    searchKeys.set(dek, k);
  }
  return k;
}

function token(kr: Keyring | null | undefined, kid: string | null, prefix: string): string {
  const key = kid ? kr?.keys.get(kid) : undefined;
  if (!key || !kr) return `'${prefix}'`;
  return `h${createHmac("sha256", searchKey(kr.tenantId, key)).update(prefix).digest("hex").slice(0, 10)}`;
}

/** The tsvector literal for a text: hashed prefixes under the active key, or the plain prefixes when not encrypting. */
export function searchVector(kr: Keyring | null | undefined, text: string): string {
  const kid = kr?.enabled && kr.active ? kr.active.id : null;
  const out = new Set<string>();
  for (const w of searchWords(text)) {
    const chars = [...w];
    for (let n = SEARCH_PREFIX_MIN; n <= Math.min(chars.length, SEARCH_PREFIX_MAX); n++) {
      out.add(token(kr, kid, chars.slice(0, n).join("")));
      if (out.size >= SEARCH_TOKEN_CAP) break;
    }
    if (out.size >= SEARCH_TOKEN_CAP) break;
  }
  return [...out].join(" ");
}

/**
 * The tsquery for "every word, as a prefix": one AND group per readable key (rows indexed before a rotation finished
 * use the old key's hashes) plus the plain words (rows indexed while encryption was off). null = no usable word.
 */
export function searchQuery(kr: Keyring | null | undefined, q: string): string | null {
  const words = searchWords(q).map((w) => [...w].slice(0, SEARCH_PREFIX_MAX).join(""));
  if (!words.length) return null;
  const groups: string[] = [];
  // Plain words only while this workspace writes its index plainly: a query never sends its words in clear otherwise.
  if (!kr?.enabled || !kr.active) groups.push(`(${words.map((w) => token(null, null, w)).join(" & ")})`);
  for (const kid of kr?.keys.keys() ?? []) groups.push(`(${words.map((w) => token(kr, kid, w)).join(" & ")})`);
  return groups.join(" | ");
}

/** The app-side check after the index matched: every query word starts some word of the text. */
export function matchesAllWords(text: string, q: string): boolean {
  const have = searchWords(text);
  return searchWords(q).every((w) => have.some((h) => h.startsWith(w)));
}

/** A short snippet around the first matching word, with the matches marked ⟦like this⟧ (as ts_headline did). */
export function snippetFor(text: string, q: string, maxWords = 24): string {
  const words = searchWords(q);
  const parts = text.split(/(\s+)/);
  const isHit = (p: string) => {
    const ws = searchWords(p);
    return ws.length > 0 && ws.some((x) => words.some((w) => x.startsWith(w)));
  };
  const tokens = parts.filter((p) => p.trim());
  let first = tokens.findIndex(isHit);
  if (first < 0) first = 0;
  const start = Math.max(0, first - 4);
  return tokens
    .slice(start, start + maxWords)
    .map((t) => (isHit(t) ? `⟦${t}⟧` : t))
    .join(" ");
}
