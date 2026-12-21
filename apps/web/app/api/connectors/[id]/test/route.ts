import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { testConnector } from "@/lib/server/gateway";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  return json(await testConnector(ctx, (await params).id));
});
