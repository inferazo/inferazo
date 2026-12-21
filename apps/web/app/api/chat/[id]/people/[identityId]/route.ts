import { removeIdentity } from "@/lib/server/chat";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string; identityId: string }> };

/** Unlink: admins anyone, members their own chat accounts. */
export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id, identityId } = await params;
  await removeIdentity(ctx, id, identityId);
  return json({ ok: true });
});
