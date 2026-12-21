import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/**
 * Encryption of saved logins (computer-logins.ts), with no server imports so it can be tested alone.
 * AES-256-GCM under a per-workspace key: HKDF of the install key (CONNECTOR_SECRET_KEY, or derived from APP_SECRET
 * as for connector secrets) with the tenant id as salt. The key is derived on use and never stored. Additional data
 * "<tenant>:<bot>:<site>:<kind>" binds each blob to its row.
 */
/** vault_source: a workspace's Bitwarden or 1Password connection (bot ""); vault_item: a bot's site mapped to an item. */
export type LoginKind = "session" | "password" | "vault_source" | "vault_item";

export function installKeyBytes(env: Record<string, string | undefined> = process.env): Buffer {
  if (env.CONNECTOR_SECRET_KEY) {
    const k = Buffer.from(env.CONNECTOR_SECRET_KEY, "base64");
    if (k.length === 32) return k;
  }
  const secret = env.APP_SECRET;
  if (!secret) throw new Error("Set CONNECTOR_SECRET_KEY or APP_SECRET to keep saved logins");
  return Buffer.from(hkdfSync("sha256", secret, "inferazo-install", "inferazo-connectors-v1", 32));
}

/** The workspace's login key: derived on use, never stored. */
export function workspaceLoginKey(tenantId: string, install: Buffer = installKeyBytes()): Buffer {
  return Buffer.from(hkdfSync("sha256", install, tenantId, "inferazo-computer-logins-v1", 32));
}

export const loginBinding = (tenantId: string, botId: string, site: string, kind: LoginKind) =>
  `${tenantId}:${botId}:${site}:${kind}`;

export function sealLogin(value: unknown, key: Buffer, bind: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(bind, "utf8"));
  const enc = Buffer.concat([c.update(JSON.stringify(value), "utf8"), c.final()]);
  return ["l1", iv.toString("base64"), c.getAuthTag().toString("base64"), enc.toString("base64")].join(":");
}

export function openLogin<T>(blob: string, key: Buffer, bind: string): T {
  const [v, iv, tag, enc] = blob.split(":");
  if (v !== "l1" || !iv || !tag || !enc) throw new Error("Unknown saved-login format");
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  d.setAAD(Buffer.from(bind, "utf8"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(enc, "base64")), d.final()]).toString("utf8")) as T;
}
