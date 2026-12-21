import { botRuns, withTenant } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { assertId } from "@/lib/server/bots";
import { notFound } from "@/lib/server/http";
import { apiAuth, apiHandle } from "@/lib/server/public-api";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/** A run's status and result (the transcript stays server-side). */
export const GET = apiHandle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await apiAuth(req, "bots");
  const { id } = await params;
  assertId(id);
  const [r] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select({
        id: botRuns.id,
        botId: botRuns.botId,
        trigger: botRuns.trigger,
        status: botRuns.status,
        result: botRuns.result,
        error: botRuns.error,
        createdAt: botRuns.createdAt,
      })
      .from(botRuns)
      .where(and(eq(botRuns.tenantId, ctx.tenantId), eq(botRuns.id, id))),
  );
  if (!r) throw notFound();
  return Response.json({ run: r });
});
