import { requireTenant } from "@/lib/server/context";
import { decideApproval, getGatewayApproval } from "@/lib/server/gateway";
import { HttpError, handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ decision?: string }>(req);
  if (b.decision !== "approve" && b.decision !== "reject")
    throw new HttpError(400, "decision must be approve or reject");
  return json(await decideApproval(ctx, (await params).id, b.decision));
});

/** One approval with its plain step and review reason (the chat's computer approval card). */
export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  return json({ approval: await getGatewayApproval(ctx, (await params).id) });
});
