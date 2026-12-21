import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/**
 * Connector secrets (mailbox passwords, OAuth tokens, API keys, OAuth client secrets) encrypted at rest with
 * the install key: CONNECTOR_SECRET_KEY (32 bytes, base64) if set, else derived from APP_SECRET with HKDF under
 * its own label, so it is never the same key as the model-source secrets.
 *
 * Each ciphertext is bound to where it belongs with AES-GCM additional data ("<tenant_id>:<record id>"):
 * a blob copied into another tenant's row, or onto another connector, fails to decrypt.
 */
export function installKey(env: Record<string, string | undefined> = process.env): Buffer {
  const explicit = env.CONNECTOR_SECRET_KEY;
  if (explicit) {
    const k = Buffer.from(explicit, "base64");
    if (k.length !== 32) throw new Error("CONNECTOR_SECRET_KEY must be 32 bytes, base64-encoded");
    return k;
  }
  const appSecret = env.APP_SECRET;
  if (!appSecret) throw new Error("Set CONNECTOR_SECRET_KEY or APP_SECRET to encrypt connector secrets");
  return Buffer.from(hkdfSync("sha256", appSecret, "inferazo-install", "inferazo-connectors-v1", 32));
}

export function binding(tenantId: string, recordId: string): string {
  return `${tenantId}:${recordId}`;
}

export function seal(value: unknown, key: Buffer, bind: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(bind, "utf8"));
  const enc = Buffer.concat([c.update(JSON.stringify(value), "utf8"), c.final()]);
  return ["c1", iv.toString("base64"), c.getAuthTag().toString("base64"), enc.toString("base64")].join(":");
}

export function unseal<T = Record<string, unknown>>(blob: string, key: Buffer, bind: string): T {
  const [v, iv, tag, enc] = blob.split(":");
  if (v !== "c1" || !iv || !tag || !enc) throw new Error("Unknown connector secret format");
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  d.setAAD(Buffer.from(bind, "utf8"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(enc, "base64")), d.final()]).toString("utf8")) as T;
}
