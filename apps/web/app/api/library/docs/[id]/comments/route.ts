import { requireTenant } from "@/lib/server/context";
import { addComment } from "@/lib/server/docs";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** { body, quote? } */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  return json(await addComment(ctx, (await params).id, await req.json()), 201);
});
