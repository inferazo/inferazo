import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { revokeLink } from "@/lib/server/pages";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string; linkId: string }> };

export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id, linkId } = await params;
  await revokeLink(ctx, id, linkId);
  return json({ ok: true });
});
