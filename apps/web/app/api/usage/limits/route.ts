import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { type LimitInput, listLimits, setLimit } from "@/lib/server/spend-limits";

export const dynamic = "force-dynamic";

/** Spending limits with this period's use and the current alerts. Members see the workspace's and their own. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await listLimits(ctx));
});

/** Set (or change) a limit: { scope: workspace|bot|person, scopeId?, period: day|month, limitUsd, emailWarning }. */
export const PUT = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const row = await setLimit(ctx, await readJson<LimitInput>(req));
  return json({ limit: row });
});
