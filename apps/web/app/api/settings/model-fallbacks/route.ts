import { checkFallbackList, isModelUse, MODEL_USES, modelOptions, savedFallbacks } from "@inferazo/bots/web";
import { loadConfig } from "@inferazo/core";
import { tenantSettings, withTenant } from "@inferazo/db";
import { eq, sql } from "drizzle-orm";
import { modelLabel } from "@/lib/privacy";
import { audit } from "@/lib/server/admin";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";
import { getSettings } from "@/lib/server/tenants";

export const dynamic = "force-dynamic";

const USE_LABELS: Record<string, string> = {
  ask: "Chat (Ask)",
  code: "Code chat",
  email: "Email triage",
  invoices: "Invoices",
  approvals: "Approval reviews",
  computers: "Computer use",
  bots: "Bots",
};

/** Backup models per use and the checker model (Settings › Model sources). Admins only. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const cfg = loadConfig();
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const settings = await getSettings(tx, ctx.tenantId);
    const uses = [];
    for (const use of MODEL_USES) {
      const options = await modelOptions(tx, cfg, ctx.tenantId, use);
      uses.push({
        use,
        label: USE_LABELS[use],
        fallbacks: await savedFallbacks(tx, ctx.tenantId, use),
        options: options.map((o) => ({
          id: o.id,
          label: `${modelLabel(o.model)} (${o.model}) · ${o.sourceName}`,
          local: o.local,
        })),
      });
    }
    return { uses, checkerModel: settings.checkerModel };
  });
  return json(out);
});

export const PATCH = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const cfg = loadConfig();
  const b = await readJson<{ use?: string; fallbacks?: unknown; checkerModel?: string | null }>(req);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    if (b.use !== undefined) {
      if (!isModelUse(b.use)) throw new HttpError(400, `use must be one of: ${MODEL_USES.join(", ")}`);
      let list: string[];
      try {
        list = await checkFallbackList(tx, cfg, ctx.tenantId, b.use, b.fallbacks);
      } catch (e) {
        throw new HttpError(400, (e as Error).message, "fallback_not_allowed");
      }
      await tx
        .update(tenantSettings)
        .set({
          modelFallbacks: sql`${tenantSettings.modelFallbacks} || ${JSON.stringify({ [b.use]: list })}::jsonb`,
          updatedAt: new Date(),
        })
        .where(eq(tenantSettings.tenantId, ctx.tenantId));
    }
    if (b.checkerModel !== undefined) {
      if (b.checkerModel !== null) {
        const ok = (await modelOptions(tx, cfg, ctx.tenantId, "ask")).some((o) => o.id === b.checkerModel);
        if (!ok) throw new HttpError(400, "That checker model is not allowed for Ask", "checker_not_allowed");
      }
      await tx
        .update(tenantSettings)
        .set({ checkerModel: b.checkerModel, updatedAt: new Date() })
        .where(eq(tenantSettings.tenantId, ctx.tenantId));
    }
  });
  await audit(ctx, "admin.model_backups", "tenant", ctx.tenantId, {
    ...(b.use !== undefined ? { use: b.use, backups: Array.isArray(b.fallbacks) ? b.fallbacks.length : 0 } : {}),
    ...(b.checkerModel !== undefined ? { checker: b.checkerModel ? "on" : "off" } : {}),
  });
  return json({ ok: true });
});
