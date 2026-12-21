import { getRun } from "@/lib/server/appliance/report";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

export const GET = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const r = await getRun(ctx.tenantId, (await params).id);
  return json({
    id: r.id,
    status: r.status,
    model: r.model,
    results: r.results,
    detail: r.detail,
    createdAt: r.createdAt,
    finishedAt: r.finishedAt,
  });
});
