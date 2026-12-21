import { pageVersion, parseLiveDoc, withTenant } from "@inferazo/db";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { memberRunner, runBlock } from "@/lib/server/live-pages";
import { readablePage } from "@/lib/server/pages";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
type P = { params: Promise<{ id: string; blockId: string }> };

/** Run one live block as me: refresh a table or chart, press a button, or send a form ({values}). */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id, blockId } = await params;
  const page = await readablePage(ctx, id);
  if (page.kind !== "live") throw new HttpError(400, "That page has no live blocks");
  const v = await withTenant(db(), ctx.tenantId, (tx) => pageVersion(tx, ctx.tenantId, page.id));
  const body = await readJson<{ values?: unknown }>(req).catch(() => ({}));
  return json(await runBlock(memberRunner(ctx), page, parseLiveDoc(v?.content ?? ""), blockId, body));
});
