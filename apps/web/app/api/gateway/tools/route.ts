import { requireTenant } from "@/lib/server/context";
import { gw, userPrincipal } from "@/lib/server/gateway";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** The tools the signed-in person's own session may call through the gateway. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const tools = await gw().gateway.listTools(ctx.tenantId, userPrincipal(ctx));
  return json({ tools: tools.map(({ inputSchema: _s, ...t }) => t) });
});
