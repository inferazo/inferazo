import { approvalRules, withTenant } from "@inferazo/db";
import { audit } from "@/lib/server/admin";
import { cleanRule, ruleView } from "@/lib/server/approval-rules";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/** Add an Ask-first or Never-ask rule (admins). */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const body = await readJson<Record<string, unknown>>(req);
  const row = await withTenant(db(), ctx.tenantId, async (tx) => {
    const r = await cleanRule(tx, ctx.tenantId, body);
    const [x] = await tx
      .insert(approvalRules)
      .values({ id: crypto.randomUUID(), tenantId: ctx.tenantId, ...r, status: "active", createdBy: ctx.userId })
      .returning();
    return x!;
  });
  const v = ruleView(row);
  await audit(ctx, "approval.rule.create", "approval_rule", row.id, { kind: v.kind, rule: v.sentence, botId: v.botId });
  return json({ rule: v }, 201);
});
