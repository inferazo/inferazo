import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/** AES-256-GCM for secrets at rest (e.g. a tenant's OpenRouter key). Key derived from APP_SECRET. */
function key(appSecret: string): Buffer {
  return createHash("sha256").update(`inferazo-secrets:${appSecret}`).digest();
}

export function encryptSecret(plain: string, appSecret: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(appSecret), iv);
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v1", iv.toString("base64"), c.getAuthTag().toString("base64"), enc.toString("base64")].join(":");
}

export function decryptSecret(blob: string, appSecret: string): string {
  const [v, iv, tag, enc] = blob.split(":");
  if (v !== "v1" || !iv || !tag || !enc) throw new Error("Unknown secret format");
  const d = createDecipheriv("aes-256-gcm", key(appSecret), Buffer.from(iv, "base64"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(enc, "base64")), d.final()]).toString("utf8");
}

export function maskSecret(s: string): string {
  return s.length <= 8 ? "••••" : `${s.slice(0, 6)}••••${s.slice(-2)}`;
}
