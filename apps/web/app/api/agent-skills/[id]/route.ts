import { composeSkillMd, deleteSkill, getSkill, skillFromText, updateSkill } from "@inferazo/bots/web";
import { withTenant } from "@inferazo/db";
import { canChangeSkill, canSeeSkill, logSkill, skillErr, skillView } from "@/lib/server/agent-skills";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, notFound, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

const UUID = /^[0-9a-f-]{36}$/i;

/** One skill in full: SKILL.md and its file list. */
export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  if (!UUID.test(id)) throw notFound();
  const row = await withTenant(db(), ctx.tenantId, (tx) => getSkill(tx, ctx.tenantId, id));
  if (!row || !canSeeSkill(ctx, row)) throw notFound();
  return json({ skill: { ...skillView(row, ctx), body: row.body } });
});

/** Edit SKILL.md ({body} or {name, description, instructions}); a draft becomes active when saved. */
export const PATCH = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  if (!UUID.test(id)) throw notFound();
  const input = await readJson<Record<string, unknown>>(req);
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const row = await getSkill(tx, ctx.tenantId, id);
    if (!row || !canSeeSkill(ctx, row)) throw notFound();
    if (!canChangeSkill(ctx, row)) throw new HttpError(403, "Only admins change workspace and bot skills", "forbidden");
    try {
      const body =
        typeof input.body === "string"
          ? input.body
          : composeSkillMd({
              name: String(input.name ?? row.name),
              description: String(input.description ?? row.description),
              instructions: String(input.instructions ?? ""),
            });
      const next = await updateSkill(tx, ctx.tenantId, row, skillFromText(body));
      await logSkill(tx, ctx, "skill.update", row.id, { name: next.name, skillScope: next.scope });
      return next;
    } catch (e) {
      skillErr(e);
    }
  });
  return json({ skill: { ...skillView(out, ctx), body: out.body } });
});

export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  if (!UUID.test(id)) throw notFound();
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const row = await getSkill(tx, ctx.tenantId, id);
    if (!row || !canSeeSkill(ctx, row)) throw notFound();
    if (!canChangeSkill(ctx, row)) throw new HttpError(403, "Only admins delete workspace and bot skills", "forbidden");
    await deleteSkill(tx, ctx.tenantId, id);
    await logSkill(tx, ctx, "skill.delete", id, { name: row.name, skillScope: row.scope });
  });
  return json({ ok: true });
});
