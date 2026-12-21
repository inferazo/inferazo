import { logActivity, withTenant } from "@inferazo/db";
import type { TenantContext } from "@/lib/server/context";
import { db } from "@/lib/server/services";

export async function providerAudit(ctx: TenantContext, action: string, detail: Record<string, unknown>) {
  await withTenant(db(), ctx.tenantId, (tx) =>
    logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action,
      targetType: "search_provider",
      targetId: String(detail.provider ?? ""),
      detail,
    }),
  );
}
