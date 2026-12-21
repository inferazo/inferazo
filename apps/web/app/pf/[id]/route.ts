import { pageVersion, withTenant } from "@inferazo/db";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle } from "@/lib/server/http";
import { frameResponse, readablePage } from "@/lib/server/pages";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** A built page's document, for the sandboxed iframe on /pages/<id> (CSP: lib/server/pages.ts). ?v= an older one. */
export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const p = await readablePage(ctx, (await params).id);
  if (p.kind !== "app") throw new HttpError(404, "Not found");
  const n = Number(new URL(req.url).searchParams.get("v")) || undefined;
  const v = await withTenant(db(), ctx.tenantId, (tx) => pageVersion(tx, ctx.tenantId, p.id, n));
  if (!v) throw new HttpError(404, "Not found");
  return frameResponse(v.content, v.data);
});
