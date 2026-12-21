import { audit } from "@/lib/server/admin";
import { createKey, getBackupConfig } from "@/lib/server/appliance/backups";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/**
 * Make the admins' backup key. The private key is in this response only: the server keeps the public key.
 * Replacing a key needs { replace: true }; backups made with the old key still need the old key.
 */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const b = await readJson<{ replace?: boolean }>(req).catch(() => ({}) as { replace?: boolean });
  const cur = await getBackupConfig(ctx.tenantId);
  if (cur.publicKeyPem && b.replace !== true) {
    throw new HttpError(409, "A backup key exists. Replace it only if the old one is lost.", "key_exists");
  }
  const k = await createKey(ctx.tenantId, ctx.userId);
  await audit(ctx, "admin.backup_key_created", "backups", ctx.tenantId, {
    keyId: k.keyId,
    replaced: !!cur.publicKeyPem,
  });
  return json({ keyId: k.keyId, privateKeyPem: k.privateKeyPem }, 201);
});
