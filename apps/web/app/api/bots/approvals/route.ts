import { pendingApprovals } from "@inferazo/bots/web";
import { withTenant } from "@inferazo/db";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json({ approvals: await withTenant(db(), ctx.tenantId, (tx) => pendingApprovals(tx, ctx.tenantId)) });
});
