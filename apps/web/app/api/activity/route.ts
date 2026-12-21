import { activityLog, withTenant } from "@inferazo/db";
import { and, desc } from "drizzle-orm";
import { activityFilters } from "@/lib/server/activity";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/** ?connector=<id> keeps one connector's rows (its calls and its admin changes); ?action=connector. a prefix;
 * ?from=&to= days (UTC, inclusive). */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const q = new URL(req.url).searchParams;
  const limit = Math.min(Number(q.get("limit") ?? 200) || 200, 1000);
  const where = activityFilters(ctx.tenantId, q);
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(activityLog)
      .where(and(...where))
      .orderBy(desc(activityLog.seq))
      .limit(limit),
  );
  return json({ activity: rows });
});
