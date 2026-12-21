import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { startOAuth } from "@/lib/server/gateway";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** (Re)starts the provider sign-in for an OAuth connector; the browser goes to authorizeUrl. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  return json({ authorizeUrl: await startOAuth(ctx, (await params).id) });
});
