import { requireTenant } from "@/lib/server/context";
import { askEdit } from "@/lib/server/docs";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** Edit by asking: { instruction } -> tracked changes to accept or reject. Nothing changes yet. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  return json(await askEdit(ctx, (await params).id, await req.json()));
});
