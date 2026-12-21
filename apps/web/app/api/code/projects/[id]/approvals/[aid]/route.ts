import { decideApproval } from "@/lib/server/codespace/agent";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** {decision: approve | decline} on a package, network or delete request of the agent. */
export const POST = handle(async (req, { params }: { params: Promise<{ id: string; aid: string }> }) => {
  const ctx = await requireTenant(req);
  const { id, aid } = await params;
  const b = await readJson<{ decision?: string }>(req);
  return json(await decideApproval(ctx, id, aid, b.decision));
});
