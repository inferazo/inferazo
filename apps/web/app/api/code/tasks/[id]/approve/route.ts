import { approve } from "@/lib/server/coding/service";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Push the new inferazo/ branch and open a merge request. Never merges. */
export const POST = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req);
  return json(await approve(ctx, (await params).id));
});
