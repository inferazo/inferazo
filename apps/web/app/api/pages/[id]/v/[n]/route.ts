import { pageVersion, withTenant } from "@inferazo/db";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json } from "@/lib/server/http";
import { readablePage } from "@/lib/server/pages";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string; n: string }> };

/** An older version of a report page, or a live page's blocks as JSON (app pages: /pf/<id>?v=<n>). */
export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id, n } = await params;
  const p = await readablePage(ctx, id);
  const v = await withTenant(db(), ctx.tenantId, (tx) => pageVersion(tx, ctx.tenantId, p.id, Number(n) || -1));
  if (!v) throw new HttpError(404, "Not found");
  return json({
    version: v.version,
    note: v.note,
    content: p.kind === "report" || p.kind === "live" ? v.content : null,
  });
});
