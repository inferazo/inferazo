import { restoreTest } from "@/lib/server/appliance/backups";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Test a restore with the admins' private key: decrypt to a scratch folder, check every checksum and row count. */
export const POST = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const { id } = await params;
  const b = await readJson<{ privateKey?: unknown }>(req);
  if (typeof b.privateKey !== "string" || !b.privateKey.includes("PRIVATE KEY") || b.privateKey.length > 4000) {
    throw new HttpError(400, "Paste the backup key file (it starts with -----BEGIN PRIVATE KEY-----)");
  }
  const r = await restoreTest(ctx.tenantId, id, b.privateKey, { userId: ctx.userId, email: ctx.email });
  return json(r);
});
