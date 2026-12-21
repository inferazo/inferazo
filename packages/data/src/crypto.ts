import { hkdfSync } from "node:crypto";
import { installKey, seal, unseal } from "@inferazo/gateway";

/**
 * Database passwords of connected data sources. AES-256-GCM (the connector vault's format) under a key of the
 * workspace's own: HKDF of the install key (CONNECTOR_SECRET_KEY, or derived from APP_SECRET) with the tenant id as
 * salt. The key is derived on use and never stored. Each blob is bound to "<tenant>:data:<source id>", so one copied
 * onto another source or into another workspace's row does not decrypt.
 */
export function workspaceDataKey(tenantId: string, env: Record<string, string | undefined> = process.env): Buffer {
  return Buffer.from(hkdfSync("sha256", installKey(env), tenantId, "inferazo-data-sources-v1", 32));
}

const bind = (tenantId: string, sourceId: string) => `${tenantId}:data:${sourceId}`;

export function sealDataSecret(tenantId: string, sourceId: string, secret: { password: string }): string {
  return seal(secret, workspaceDataKey(tenantId), bind(tenantId, sourceId));
}

export function openDataSecret(tenantId: string, sourceId: string, blob: string): { password: string } {
  return unseal<{ password: string }>(blob, workspaceDataKey(tenantId), bind(tenantId, sourceId));
}
