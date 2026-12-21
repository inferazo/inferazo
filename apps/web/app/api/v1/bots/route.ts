import { botOptionId } from "@inferazo/bots/web";
import { bots, withTenant } from "@inferazo/db";
import { asc, eq } from "drizzle-orm";
import { apiAuth, apiHandle } from "@/lib/server/public-api";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

export const GET = apiHandle(async (req) => {
  const ctx = await apiAuth(req, "bots");
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select({
        id: bots.id,
        name: bots.name,
        enabled: bots.enabled,
        model: bots.model,
        modelSourceId: bots.modelSourceId,
        backupModel: bots.backupModel,
      })
      .from(bots)
      .where(eq(bots.tenantId, ctx.tenantId))
      .orderBy(asc(bots.name)),
  );
  // model: the bot's model as a model option id ("<source>::<model>"); null = the workspace default.
  return Response.json({
    bots: rows.map(({ model, modelSourceId, ...b }) => ({ ...b, model: botOptionId({ model, modelSourceId }) })),
  });
});
