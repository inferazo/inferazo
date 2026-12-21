import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { parseUsageQuery, usageReport } from "@/lib/server/usage";

export const dynamic = "force-dynamic";

/** Usage over ?from&to (ISO), optionally ?bot= and ?person= (admins). Members get their own use only. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await usageReport(ctx, parseUsageQuery(new URL(req.url))));
});
