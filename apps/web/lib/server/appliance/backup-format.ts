import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
  randomBytes,
} from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { open, stat } from "node:fs/promises";

/**
 * Backup file format (".izb"), encrypted so only the office's admins can read it:
 *
 *   "IZB1" | u32 header length | header JSON | AES-256-GCM ciphertext | 16-byte GCM tag
 *
 * The admins hold an X25519 private key (downloaded once, never stored on the server); the server keeps only the
 * public key. Each backup makes a fresh ephemeral X25519 pair, derives the AES key with ECDH + HKDF-SHA256 and
 * writes the ephemeral public key in the header, so nightly backups run unattended but the server (and anyone
 * who copies the backup disk) cannot read them. The header is bound to the ciphertext as GCM additional data.
 *
 * Plaintext is a sequence of entries: u32 name length | name (utf8) | u64 data length | data. The first entry is
 * "manifest.json" (sha256 and size of every other entry, row counts per table).
 */
const MAGIC = Buffer.from("IZB1");
const INFO = Buffer.from("inferazo-backup-v1");

export interface BackupHeader {
  v: 1;
  tenantId: string;
  createdAt: string;
  /** base64 DER (spki) of the ephemeral X25519 public key */
  epk: string;
  iv: string;
  /** sha256 of the admins' public key, to tell which key a backup needs */
  keyId: string;
}

export function newAdminKeyPair(): { publicKeyPem: string; privateKeyPem: string; keyId: string } {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  return {
    publicKeyPem,
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    keyId: keyIdOf(publicKeyPem),
  };
}

export function keyIdOf(publicKeyPem: string): string {
  const der = createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
  return createHash("sha256").update(der).digest("hex").slice(0, 16);
}

/** The public key that matches a private key PEM (to check the admin pasted the right one). */
export function publicFromPrivate(privateKeyPem: string): string {
  return createPublicKey(createPrivateKey(privateKeyPem)).export({ type: "spki", format: "pem" }).toString();
}

function aesKey(priv: KeyObject, pub: KeyObject, salt: Buffer): Buffer {
  const shared = diffieHellman({ privateKey: priv, publicKey: pub });
  return Buffer.from(hkdfSync("sha256", shared, salt, INFO, 32));
}

function encodeEntry(name: string, data: Buffer): Buffer[] {
  const n = Buffer.from(name, "utf8");
  const h = Buffer.alloc(4 + n.length + 8);
  h.writeUInt32BE(n.length, 0);
  n.copy(h, 4);
  h.writeBigUInt64BE(BigInt(data.length), 4 + n.length);
  return [h, data];
}

export interface Entry {
  name: string;
  data: Buffer;
}

/** Write entries (from an async source, so files are read one at a time) into an encrypted backup file. */
export async function writeBackup(
  file: string,
  meta: { tenantId: string; adminPublicKeyPem: string },
  entries: AsyncIterable<Entry>,
): Promise<{ bytes: number; sha256: string }> {
  const adminPub = createPublicKey(meta.adminPublicKeyPem);
  const eph = generateKeyPairSync("x25519");
  const iv = randomBytes(12);
  const header: BackupHeader = {
    v: 1,
    tenantId: meta.tenantId,
    createdAt: new Date().toISOString(),
    epk: eph.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    iv: iv.toString("base64"),
    keyId: keyIdOf(meta.adminPublicKeyPem),
  };
  const hjson = Buffer.from(JSON.stringify(header), "utf8");
  const hlen = Buffer.alloc(4);
  hlen.writeUInt32BE(hjson.length);
  const prefix = Buffer.concat([MAGIC, hlen, hjson]);
  const key = aesKey(eph.privateKey, adminPub, iv);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(prefix);
  const out = createWriteStream(file, { mode: 0o600 });
  const hash = createHash("sha256");
  let bytes = 0;
  const write = (b: Buffer) =>
    new Promise<void>((ok, bad) => {
      if (b.length === 0) return ok();
      hash.update(b);
      bytes += b.length;
      out.write(b, (e) => (e ? bad(e) : ok()));
    });
  try {
    await write(prefix);
    for await (const e of entries) for (const part of encodeEntry(e.name, e.data)) await write(c.update(part));
    await write(c.final());
    await write(c.getAuthTag());
  } finally {
    await new Promise<void>((ok) => out.end(ok));
  }
  return { bytes, sha256: hash.digest("hex") };
}

export async function readHeader(file: string): Promise<{ header: BackupHeader; prefixLength: number }> {
  const fh = await open(file, "r");
  try {
    const head = Buffer.alloc(8);
    await fh.read(head, 0, 8, 0);
    if (!head.subarray(0, 4).equals(MAGIC)) throw new Error("Not an Inferazo backup file");
    const hlen = head.readUInt32BE(4);
    if (hlen > 64 * 1024) throw new Error("Backup header too large");
    const h = Buffer.alloc(hlen);
    await fh.read(h, 0, hlen, 8);
    return { header: JSON.parse(h.toString("utf8")) as BackupHeader, prefixLength: 8 + hlen };
  } finally {
    await fh.close();
  }
}

/**
 * Decrypt a backup with the admins' private key and hand each entry to onEntry, streaming. Throws if the key is
 * wrong or the file was changed (the GCM tag is checked at the end; callers must not trust entries before that,
 * so restore tests write to a scratch area and only count it once this resolves).
 */
export async function readBackup(
  file: string,
  privateKeyPem: string,
  onEntry: (e: Entry) => Promise<void> | void,
): Promise<BackupHeader> {
  const { header, prefixLength } = await readHeader(file);
  const size = (await stat(file)).size;
  if (size < prefixLength + 16) throw new Error("Backup file is truncated");
  const prefix = Buffer.alloc(prefixLength);
  const tag = Buffer.alloc(16);
  const fh = await open(file, "r");
  try {
    await fh.read(prefix, 0, prefixLength, 0);
    await fh.read(tag, 0, 16, size - 16);
  } finally {
    await fh.close();
  }
  const priv = createPrivateKey(privateKeyPem);
  const epk = createPublicKey({ key: Buffer.from(header.epk, "base64"), format: "der", type: "spki" });
  const iv = Buffer.from(header.iv, "base64");
  const d = createDecipheriv("aes-256-gcm", aesKey(priv, epk, iv), iv);
  d.setAAD(prefix);
  d.setAuthTag(tag);
  let buf = Buffer.alloc(0);
  const drain = async () => {
    for (;;) {
      if (buf.length < 4) return;
      const nlen = buf.readUInt32BE(0);
      if (buf.length < 4 + nlen + 8) return;
      const dlen = Number(buf.readBigUInt64BE(4 + nlen));
      const total = 4 + nlen + 8 + dlen;
      if (buf.length < total) return;
      const name = buf.subarray(4, 4 + nlen).toString("utf8");
      const data = Buffer.from(buf.subarray(4 + nlen + 8, total));
      buf = buf.subarray(total);
      await onEntry({ name, data });
    }
  };
  const stream = createReadStream(file, { start: prefixLength, end: size - 17 });
  for await (const chunk of stream) {
    buf = Buffer.concat([buf, d.update(chunk as Buffer)]);
    await drain();
  }
  try {
    buf = Buffer.concat([buf, d.final()]);
  } catch {
    throw new Error("The key does not open this backup, or the file was changed");
  }
  await drain();
  if (buf.length) throw new Error("Backup ends in the middle of an entry");
  return header;
}

export const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
