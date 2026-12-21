import { approvalRules, withTenant } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { audit } from "@/lib/server/admin";
import { cleanRule, ruleView } from "@/lib/server/approval-rules";
import { assertId } from "@/lib/server/bots";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, notFound, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/**
 * Edit a rule, or answer a bot's suggestion: {status: "active"} accepts it, {status: "dismissed"} says no (it is not
 * suggested again). Admins only: a bot can suggest a rule, never accept one.
 */
export const PATCH = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const { id } = await params;
  assertId(id);
  const body = await readJson<Record<string, unknown>>(req);
  const { row, action } = await withTenant(db(), ctx.tenantId, async (tx) => {
    const [cur] = await tx
      .select()
      .from(approvalRules)
      .where(and(eq(approvalRules.tenantId, ctx.tenantId), eq(approvalRules.id, id)));
    if (!cur) throw notFound();
    let set: Partial<typeof approvalRules.$inferInsert>;
    let action: string;
    if (body.status !== undefined && Object.keys(body).length === 1) {
      if (body.status !== "active" && body.status !== "dismissed")
        throw new HttpError(400, "status: active or dismissed");
      if (cur.status !== "suggested") throw new HttpError(409, "Only a suggestion can be accepted or dismissed");
      set = { status: body.status };
      action = body.status === "active" ? "approval.rule.accept" : "approval.rule.dismiss";
    } else {
      set = await cleanRule(tx, ctx.tenantId, {
        kind: cur.kind,
        text: cur.text,
        tool: cur.tool,
        conditions: cur.conditions,
        botId: cur.botId,
        ...body,
      });
      action = "approval.rule.update";
    }
    const [x] = await tx
      .update(approvalRules)
      .set({ ...set, updatedAt: new Date() })
      .where(and(eq(approvalRules.tenantId, ctx.tenantId), eq(approvalRules.id, id)))
      .returning();
    return { row: x!, action };
  });
  const v = ruleView(row);
  await audit(ctx, action, "approval_rule", id, { kind: v.kind, rule: v.sentence });
  return json({ rule: v });
});

export const DELETE = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const { id } = await params;
  assertId(id);
  const [row] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .delete(approvalRules)
      .where(and(eq(approvalRules.tenantId, ctx.tenantId), eq(approvalRules.id, id)))
      .returning(),
  );
  if (!row) throw notFound();
  await audit(ctx, "approval.rule.delete", "approval_rule", id, { rule: ruleView(row).sentence });
  return json({ ok: true });
});
