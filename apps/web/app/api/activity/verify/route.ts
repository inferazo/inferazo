import { verifyActivityLog, withTenant } from "@inferazo/db";
import { audit } from "@/lib/server/admin";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/** "Verify log integrity": walks this workspace's hash chain in the database. The check itself is logged. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const result = await withTenant(db(), ctx.tenantId, (tx) => verifyActivityLog(tx));
  await audit(ctx, "admin.activity_verify", "tenant", ctx.tenantId, {
    ok: result.ok,
    checked: result.checked,
    ...(result.ok ? {} : { problem: result.problem, badSeq: result.badSeq }),
  });
  return json(result);
});
