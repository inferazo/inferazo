import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { revokeBot } from "@/lib/server/gateway";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  await revokeBot(ctx, (await params).id);
  return json({ ok: true });
});
