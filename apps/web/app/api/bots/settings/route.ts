import { modelOptions } from "@inferazo/bots/web";
import { loadConfig } from "@inferazo/core";
import { tenantSettings, withTenant } from "@inferazo/db";
import { eq } from "drizzle-orm";
import { audit } from "@/lib/server/admin";
import { botCreators, canCreateBots, isAdminCtx } from "@/lib/server/bot-ownership";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/** Members' bots (All bots, admins change it): who can make bots and the models members may pick. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(
    await withTenant(db(), ctx.tenantId, async (tx) => {
      const [s] = await tx
        .select({ m: tenantSettings.memberBotModels })
        .from(tenantSettings)
        .where(eq(tenantSettings.tenantId, ctx.tenantId));
      return {
        botCreators: await botCreators(tx, ctx.tenantId),
        canCreate: await canCreateBots(tx, ctx),
        memberBotModels: s?.m ?? null,
        canChange: isAdminCtx(ctx),
      };
    }),
  );
});

export const PATCH = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const b = await readJson<{ botCreators?: unknown; memberBotModels?: unknown }>(req);
  const set: Partial<typeof tenantSettings.$inferInsert> = {};
  if (b.botCreators !== undefined) {
    if (b.botCreators !== "everyone" && b.botCreators !== "admins")
      throw new HttpError(400, "Who can make bots: everyone or admins", "invalid");
    set.botCreators = b.botCreators;
  }
  await withTenant(db(), ctx.tenantId, async (tx) => {
    if (b.memberBotModels !== undefined) {
      if (b.memberBotModels === null) set.memberBotModels = null;
      else {
        if (!Array.isArray(b.memberBotModels) || b.memberBotModels.length > 200)
          throw new HttpError(400, "Members' models: a list of models", "invalid");
        const allowed = new Set((await modelOptions(tx, loadConfig(), ctx.tenantId, "bots")).map((o) => o.id));
        const list = [...new Set(b.memberBotModels.map(String))];
        if (list.some((id) => !allowed.has(id)))
          throw new HttpError(400, "A model on the list is not allowed for bots", "model_not_allowed");
        set.memberBotModels = list;
      }
    }
    if (!Object.keys(set).length) throw new HttpError(400, "Nothing to change", "invalid");
    await tx
      .update(tenantSettings)
      .set({ ...set, updatedAt: new Date() })
      .where(eq(tenantSettings.tenantId, ctx.tenantId));
  });
  await audit(ctx, "admin.bot_makers", "tenant", ctx.tenantId, {
    ...(set.botCreators ? { botCreators: set.botCreators } : {}),
    ...(b.memberBotModels !== undefined
      ? { memberModels: set.memberBotModels === null ? "every model allowed for bots" : set.memberBotModels?.length }
      : {}),
  });
  return json({ ok: true });
});
