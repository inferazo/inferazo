import { memberBotModels, modelOptions, workspaceBotBackups } from "@inferazo/bots/web";
import { loadConfig } from "@inferazo/core";
import { modelSources, withTenant } from "@inferazo/db";
import { eq } from "drizzle-orm";
import { modelLabel } from "@/lib/privacy";
import { canCreateBots, editsAnyBot, isAdminCtx } from "@/lib/server/bot-ownership";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { openRouterPricing } from "@/lib/server/models";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/** "$0.042 in, $0.12 out per million tokens" from OpenRouter's per-token prices; null when unknown or free. */
function costHint(p: { prompt: number; completion: number } | undefined): string | null {
  if (!p || (!p.prompt && !p.completion)) return null;
  const m = (v: number) => {
    const x = v * 1_000_000;
    return `$${x < 0.1 ? x.toFixed(3) : x < 10 ? x.toFixed(2) : x.toFixed(0)}`;
  };
  return `${m(p.prompt)} in, ${m(p.completion)} out per million tokens`;
}

/**
 * The model picker of a bot and a routine (Settings → Bot, New Bot → Advanced, the routine editor): the models this
 * person may pick, each with where it runs and, when metered, what it costs. "Workspace default" is the empty choice.
 * Admins also get every model allowed for bots and the members' list (All bots → Members' bots).
 */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const cfg = loadConfig();
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const admin = isAdminCtx(ctx);
    const all = await modelOptions(tx, cfg, ctx.tenantId, "bots");
    const members = await memberBotModels(tx, ctx.tenantId);
    const sources = new Map(
      (await tx.select().from(modelSources).where(eq(modelSources.tenantId, ctx.tenantId))).map((s) => [s.id, s]),
    );
    const describe = async (o: (typeof all)[number]) => {
      const src = o.sourceId ? sources.get(o.sourceId) : undefined;
      const metered = cfg.mode === "saas" || src?.kind === "openrouter";
      const price = metered ? await openRouterPricing(src?.baseUrl ?? cfg.openrouter.baseUrl, o.model) : undefined;
      return {
        id: o.id,
        name: modelLabel(o.model),
        model: o.model,
        sourceName: o.sourceName,
        local: o.local,
        where: o.local
          ? "Runs on your server"
          : cfg.mode === "saas"
            ? "Runs on our cloud, zero data retention"
            : "Sent to OpenRouter, zero data retention",
        cost: metered ? (costHint(price) ?? "Metered") : null,
      };
    };
    const mine = admin || members === null ? all : all.filter((o) => members.includes(o.id));
    return {
      options: await Promise.all(mine.map(describe)),
      // What "Workspace default" means here, in words.
      defaultLabel:
        cfg.mode === "saas"
          ? `${modelLabel(cfg.openrouter.defaultModel)}, Inferazo Cloud's default`
          : cfg.localModel.model
            ? `${modelLabel(cfg.localModel.model)} on this server`
            : "This server's model",
      workspaceBackups: await workspaceBotBackups(tx, ctx.tenantId),
      restricted: !admin && members !== null,
      ...(admin ? { all: await Promise.all(all.map(describe)), memberModels: members } : {}),
      canPick: admin || (await canCreateBots(tx, ctx)) || (await editsAnyBot(tx, ctx)),
    };
  });
  return json(out);
});
