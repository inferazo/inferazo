import { approve, assertOnprem, cancel, tonightAt } from "@/lib/server/appliance/updates";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** { action: "approve", installAt?: ISO time (default tonight 22:00) } or { action: "cancel" } */
export const POST = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  assertOnprem();
  const { id } = await params;
  const b = await readJson<{ action?: string; installAt?: string }>(req);
  if (b.action === "cancel") return json(await cancel(ctx, id));
  if (b.action !== "approve") throw new HttpError(400, "action must be approve or cancel");
  const at = b.installAt ? new Date(b.installAt) : tonightAt();
  if (Number.isNaN(at.getTime())) throw new HttpError(400, "installAt is not a time");
  return json(await approve(ctx, id, at));
});
