import { loadConfig } from "@inferazo/core";
import {
  type ByokConfig,
  backupRuns,
  decryptAllowed,
  EncryptionJobError,
  type KeyStatus,
  keyStatus,
  rotateKek,
  setKekSource,
  startEncryptionJob,
  withTenant,
} from "@inferazo/db";
import { assertAllowedHost } from "@inferazo/gateway";
import { and, desc, eq } from "drizzle-orm";
import { audit } from "./admin";
import type { TenantContext } from "./context";
import { entitlements } from "./entitlements";
import { HttpError } from "./http";
import { db } from "./services";

/**
 * Settings → Encryption (docs/security/encryption-at-rest.md): key status, "Rotate now" for the key-encryption key
 * (rewrap, instant) and the data key (background re-encryption with progress), encrypting data from before the
 * feature (after a backup), the workspace's own key (BYOK: Team plan on the hosted service, any workspace on an
 * install), and the admin-only decrypt that the server must allow with CONTENT_ENCRYPTION_ALLOW_DECRYPT=1.
 */
export interface EncryptionView extends KeyStatus {
  mode: "saas" | "onprem";
  canUseOwnKey: boolean;
  decryptAllowed: boolean;
  lastBackupAt: string | null;
}

/** A backup this recent counts as "backed up first" for encrypting existing data on an install. */
const BACKUP_FRESH_MS = 24 * 3600_000;

export async function encryptionView(ctx: TenantContext): Promise<EncryptionView> {
  const st = await keyStatus(db(), ctx.tenantId);
  const [b] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select({ at: backupRuns.finishedAt })
      .from(backupRuns)
      .where(and(eq(backupRuns.tenantId, ctx.tenantId), eq(backupRuns.kind, "backup"), eq(backupRuns.status, "ok")))
      .orderBy(desc(backupRuns.createdAt))
      .limit(1),
  );
  return {
    ...st,
    mode: loadConfig().mode,
    canUseOwnKey: (await entitlements(ctx.tenantId)).byok,
    decryptAllowed: decryptAllowed(),
    lastBackupAt: b?.at?.toISOString() ?? null,
  };
}

function clean(v: unknown, max = 300): string {
  return String(v ?? "")
    .trim()
    .slice(0, max);
}

export async function encryptionAction(
  ctx: TenantContext,
  b: { action?: unknown; backupConfirmed?: unknown; confirm?: unknown; byok?: Record<string, unknown> },
): Promise<EncryptionView> {
  const action = String(b.action ?? "");
  try {
    if (action === "encrypt") {
      // On an install, encrypting existing data rewrites every row and file: back up first.
      if (loadConfig().mode === "onprem" && b.backupConfirmed !== true) {
        const v = await encryptionView(ctx);
        if (!v.lastBackupAt || Date.now() - Date.parse(v.lastBackupAt) > BACKUP_FRESH_MS)
          throw new HttpError(
            409,
            "Make a backup first (Admin → Backups), or tick that you have one, then start encrypting.",
            "backup_first",
          );
      }
      await startEncryptionJob(db(), ctx.tenantId, "encrypt", ctx.userId);
      await audit(ctx, "encryption.encrypt_start", "tenant", ctx.tenantId, {});
    } else if (action === "rotate_kek") {
      const r = await rotateKek(db(), ctx.tenantId);
      await audit(ctx, "encryption.kek_rotate", "tenant", ctx.tenantId, { rewrapped: r.rewrapped });
    } else if (action === "rotate_dek") {
      await startEncryptionJob(db(), ctx.tenantId, "rotate_dek", ctx.userId);
      await audit(ctx, "encryption.dek_rotate_start", "tenant", ctx.tenantId, {});
    } else if (action === "decrypt") {
      if (b.confirm !== "DECRYPT")
        throw new HttpError(400, "Type DECRYPT to confirm storing this workspace's content unencrypted", "confirm");
      await startEncryptionJob(db(), ctx.tenantId, "decrypt", ctx.userId);
      await audit(ctx, "encryption.decrypt_start", "tenant", ctx.tenantId, {});
    } else if (action === "own_key") {
      if (!(await entitlements(ctx.tenantId)).byok)
        throw new HttpError(403, "Your own encryption key is part of the Team plan", "plan_required");
      const o = b.byok ?? {};
      const cfg: ByokConfig = {
        kind: "vault",
        addr: clean(o.addr),
        mount: clean(o.mount, 100) || "transit",
        keyName: clean(o.keyName, 200),
        namespace: clean(o.namespace, 200) || null,
      };
      const token = clean(o.token, 2000);
      if (!/^https?:\/\//.test(cfg.addr)) throw new HttpError(400, "Give the key service's address (https://...)");
      if (loadConfig().mode === "saas") {
        if (!cfg.addr.startsWith("https://")) throw new HttpError(400, "The key service must be reached over https");
        // The hosted service must not become a way into its own network.
        await assertAllowedHost(new URL(cfg.addr).hostname, "saas").catch((e: Error) => {
          throw new HttpError(400, e.message, "private_host");
        });
      }
      if (!cfg.keyName || !token) throw new HttpError(400, "Give the Transit key's name and a token that may use it");
      await setKekSource(db(), ctx.tenantId, { provider: "byok", byok: cfg, token });
      await audit(ctx, "encryption.own_key_on", "tenant", ctx.tenantId, {
        host: new URL(cfg.addr).host,
        key: cfg.keyName,
      });
    } else if (action === "own_key_off") {
      await setKekSource(db(), ctx.tenantId, { provider: "install" });
      await audit(ctx, "encryption.own_key_off", "tenant", ctx.tenantId, {});
    } else {
      throw new HttpError(400, "Unknown action");
    }
  } catch (e) {
    if (e instanceof EncryptionJobError) throw new HttpError(409, e.message, e.code);
    if (e instanceof HttpError) throw e;
    // Key service errors (unreachable Vault, refused token) in plain words.
    throw new HttpError(502, (e as Error).message.slice(0, 300), "key_service");
  }
  return encryptionView(ctx);
}
