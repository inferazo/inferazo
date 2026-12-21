import { cancelPlan, resumePlan } from "@/lib/server/billing/service";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Cancel at the period end ({}), or undo that before it happens ({resume: true}). */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ resume?: boolean }>(req).catch(() => ({}) as { resume?: boolean });
  return json(b.resume ? await resumePlan(ctx) : await cancelPlan(ctx));
});
