import { APPROVAL_MODE_LABELS, modeRefusal } from "@inferazo/bots/web";
import { loadConfig } from "@inferazo/core";
import { approvalRules, bots, tenantSettings, withTenant } from "@inferazo/db";
import { and, asc, eq, ne } from "drizzle-orm";
import { audit } from "@/lib/server/admin";
import { ruleView } from "@/lib/server/approval-rules";
import { toolCatalog } from "@/lib/server/bots";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/** Settings › Approvals: the review mode, the Ask-first and Never-ask rules, bots' suggestions. Admins only. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const mode = loadConfig().mode;
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const [s] = await tx
      .select({ mode: tenantSettings.approvalMode })
      .from(tenantSettings)
      .where(eq(tenantSettings.tenantId, ctx.tenantId));
    const rules = await tx
      .select()
      .from(approvalRules)
      .where(and(eq(approvalRules.tenantId, ctx.tenantId), ne(approvalRules.status, "dismissed")))
      .orderBy(asc(approvalRules.createdAt));
    const bs = await tx
      .select({ id: bots.id, name: bots.name, approvalMode: bots.approvalMode })
      .from(bots)
      .where(eq(bots.tenantId, ctx.tenantId))
      .orderBy(asc(bots.name));
    return { mode: s?.mode ?? "ask", rules: rules.map(ruleView), bots: bs };
  });
  const tools = (await toolCatalog(ctx.tenantId)).map((t) => ({
    name: t.name,
    connector: t.connector,
    effect: t.effect,
    description: t.description,
  }));
  return json({
    ...out,
    appMode: mode,
    modes: Object.entries(APPROVAL_MODE_LABELS).map(([id, l]) => ({
      id,
      ...l,
      available: modeRefusal(id, mode) === null,
    })),
    tools,
  });
});

export const PATCH = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const { mode } = await readJson<{ mode?: string }>(req);
  const why = modeRefusal(mode, loadConfig().mode);
  if (why) throw new HttpError(400, why, "invalid");
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .update(tenantSettings)
      .set({ approvalMode: mode!, updatedAt: new Date() })
      .where(eq(tenantSettings.tenantId, ctx.tenantId)),
  );
  await audit(ctx, "approval.mode.change", "tenant", ctx.tenantId, { mode });
  return json({ ok: true, mode });
});
