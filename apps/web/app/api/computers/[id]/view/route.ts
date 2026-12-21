import { viewLink } from "@/lib/server/computers";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ interactive?: unknown }>(req);
  return json(await viewLink(ctx, (await params).id, b.interactive === true));
});
