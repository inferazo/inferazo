import { requireTenant } from "@/lib/server/context";
import { deleteComment, updateComment } from "@/lib/server/docs";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string; cid: string }> };

/** { resolved: boolean } */
export const PATCH = handle(async (req, { params }: P) => {
  const p = await params;
  return json(await updateComment(await requireTenant(req), p.id, p.cid, await req.json()));
});

export const DELETE = handle(async (req, { params }: P) => {
  const p = await params;
  return json(await deleteComment(await requireTenant(req), p.id, p.cid));
});
