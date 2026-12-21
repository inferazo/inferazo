import { requireTenant } from "@/lib/server/context";
import { handle } from "@/lib/server/http";
import { parseUsageQuery, usageCsv } from "@/lib/server/usage";

export const dynamic = "force-dynamic";

/** The Usage page's range as CSV: one line per day, bot, person and model. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const q = parseUsageQuery(new URL(req.url));
  const body = await usageCsv(ctx, q);
  const name = `usage-${q.from.toISOString().slice(0, 10)}-to-${q.to.toISOString().slice(0, 10)}.csv`;
  return new Response(body, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${name}"`,
      "cache-control": "no-store",
    },
  });
});
