import { setAppApprovalMode } from "@/lib/server/apps";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** {approvalMode: "ask" | "auto" | "never" | null}: this app's own approval mode (null follows each bot's). */
export const PATCH = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const b = await readJson<{ approvalMode?: unknown }>(req);
  return json(await setAppApprovalMode(ctx, (await params).id, b.approvalMode ?? null));
});
