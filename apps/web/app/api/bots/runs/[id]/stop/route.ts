import { stopRun } from "@inferazo/bots/web";
import { botRuns, withTenant } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { assertId, isAdmin } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, notFound } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/** Stop a run: its token stops working at once, so the sandbox can do nothing more. */
export const POST = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  const r = await withTenant(db(), ctx.tenantId, async (tx) => {
    const [run] = await tx
      .select({ createdBy: botRuns.createdBy })
      .from(botRuns)
      .where(and(eq(botRuns.tenantId, ctx.tenantId), eq(botRuns.id, id)));
    if (!run) throw notFound();
    if (!isAdmin(ctx) && run.createdBy !== ctx.userId) throw new HttpError(403, "Only admins can stop this run");
    return stopRun(tx, ctx.tenantId, id, ctx.userId);
  });
  return json({ stopped: !!r });
});
