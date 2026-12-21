import { activityLog, withTenant } from "@inferazo/db";
import { and, asc, gt } from "drizzle-orm";
import { activityFilters, csvRow, EXPORT_COLUMNS, exportCsvLine, exportJsonLine } from "@/lib/server/activity";
import { audit } from "@/lib/server/admin";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

const PAGE = 1000;

/**
 * The activity log as a file, streamed page by page (oldest first, by entry number), with the same filters as the
 * Activity page: ?format=csv|jsonl&action=&connector=&from=&to=. Every stored field is included, with the event and
 * its details in words beside the raw values; the entry number and hashes let a reader check the chain themselves.
 */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const q = new URL(req.url).searchParams;
  const format = q.get("format") ?? "csv";
  if (format !== "csv" && format !== "jsonl") throw new HttpError(400, "format must be csv or jsonl");
  const where = activityFilters(ctx.tenantId, q);
  const filter = Object.fromEntries([...q].filter(([k]) => ["action", "connector", "from", "to"].includes(k)));
  await audit(ctx, "admin.activity_export", "tenant", ctx.tenantId, { format, filter });
  const tenantId = ctx.tenantId;
  let after = 0;
  let headerSent = false;
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!headerSent) {
          headerSent = true;
          if (format === "csv") {
            controller.enqueue(enc.encode(`﻿${csvRow([...EXPORT_COLUMNS])}`));
            return;
          }
        }
        const rows = await withTenant(db(), tenantId, (tx) =>
          tx
            .select()
            .from(activityLog)
            .where(and(...where, gt(activityLog.seq, after)))
            .orderBy(asc(activityLog.seq))
            .limit(PAGE),
        );
        if (rows.length === 0) {
          controller.close();
          return;
        }
        after = Number(rows[rows.length - 1]!.seq);
        const text = rows.map(format === "csv" ? exportCsvLine : exportJsonLine).join("");
        controller.enqueue(enc.encode(text));
        if (rows.length < PAGE) controller.close();
      } catch (e) {
        ctx.log.error("activity export failed", { error: (e as Error).message });
        controller.error(e);
      }
    },
  });
  const day = new Date().toISOString().slice(0, 10);
  return new Response(stream, {
    headers: {
      "content-type": format === "csv" ? "text/csv; charset=utf-8" : "application/x-ndjson; charset=utf-8",
      "content-disposition": `attachment; filename="activity-${day}.${format === "csv" ? "csv" : "jsonl"}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
});
