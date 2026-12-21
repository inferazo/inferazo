import { activityLog, withTenant } from "@inferazo/db";
import { and, desc, eq, gt, like, type SQL } from "drizzle-orm";
import { HttpError } from "@/lib/server/http";
import { apiAuth, apiHandle } from "@/lib/server/public-api";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/** The workspace's Activity log, newest first. ?since=<ISO time>&action=<prefix>&limit=<1..1000>. */
export const GET = apiHandle(async (req) => {
  const ctx = await apiAuth(req, "activity:read");
  const q = new URL(req.url).searchParams;
  const limit = Math.min(Math.max(Number(q.get("limit") ?? 200) || 200, 1), 1000);
  const where: SQL[] = [eq(activityLog.tenantId, ctx.tenantId)];
  const action = q.get("action");
  if (action) {
    if (!/^[a-z_.]{1,40}$/.test(action)) throw new HttpError(400, "action is a prefix like connector. or ask.question");
    where.push(like(activityLog.action, `${action}%`));
  }
  const since = q.get("since");
  if (since) {
    const d = new Date(since);
    if (Number.isNaN(d.getTime())) throw new HttpError(400, "since must be an ISO date-time");
    where.push(gt(activityLog.createdAt, d));
  }
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(activityLog)
      .where(and(...where))
      .orderBy(desc(activityLog.createdAt))
      .limit(limit),
  );
  return Response.json({ activity: rows });
});
