import { getRun, reportHtml } from "@/lib/server/appliance/report";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Download the report as one HTML file (no scripts, nothing loaded from outside). */
export const GET = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const r = await getRun(ctx.tenantId, (await params).id);
  const day = r.createdAt.toISOString().slice(0, 10);
  return new Response(reportHtml(r, ctx.tenantName), {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-disposition": `attachment; filename="acceptance-report-${day}-${r.id.slice(0, 8)}.html"`,
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
      "cache-control": "no-store",
    },
  });
});
