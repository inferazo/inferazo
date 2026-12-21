import { requireTenant } from "@/lib/server/context";
import { setShare } from "@/lib/server/create/service";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** {on: true} makes a read-only link; {on: false} removes it. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ on?: unknown }>(req);
  return json(await setShare(ctx, (await params).id, b.on === true));
});
