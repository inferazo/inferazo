import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { buildPage } from "@/lib/server/pages";

export const dynamic = "force-dynamic";
export const maxDuration = 180;
type P = { params: Promise<{ id: string }> };

/** Edit by asking: a new version of a built page. Body: {request, data?}. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ request?: string; data?: unknown }>(req);
  return json(await buildPage(ctx, { request: b.request ?? "", data: b.data, pageId: (await params).id }), 201);
});
