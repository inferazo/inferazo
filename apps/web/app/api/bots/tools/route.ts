import { toolCatalog } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json({ tools: await toolCatalog(ctx.tenantId) });
});
