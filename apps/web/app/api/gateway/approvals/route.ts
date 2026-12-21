import { requireTenant } from "@/lib/server/context";
import { listApprovals } from "@/lib/server/gateway";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const status = new URL(req.url).searchParams.get("status") ?? "pending";
  return json({
    approvals: await listApprovals(
      ctx,
      ["pending", "approved", "rejected", "failed"].includes(status) ? status : "pending",
    ),
  });
});
