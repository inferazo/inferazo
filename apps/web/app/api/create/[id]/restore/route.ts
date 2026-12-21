import { requireTenant } from "@/lib/server/context";
import { restoreVersion } from "@/lib/server/create/service";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** {n}: show an earlier finished version again. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ n?: unknown }>(req);
  return json(await restoreVersion(ctx, (await params).id, Math.floor(Number(b.n))));
});
