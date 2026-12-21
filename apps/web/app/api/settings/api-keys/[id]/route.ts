import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { revokeApiKey } from "@/lib/server/public-api";

export const dynamic = "force-dynamic";

export const DELETE = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  await revokeApiKey(ctx, (await params).id);
  return json({ ok: true });
});
