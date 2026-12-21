import { logActivity, scribeTemplates, withTenant } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { assertId } from "@/lib/server/bots";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { scribeTemplateChoices } from "@/lib/server/scribe";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/** The note templates this person may pick (general, the ones switched-on packs add, the workspace's own). */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await scribeTemplateChoices(ctx));
});

/** A workspace admin adds a custom template: a name and instructions for the note. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const i = await readJson<{ name?: string; instructions?: string }>(req);
  const name = String(i.name ?? "")
    .trim()
    .slice(0, 80);
  const instructions = String(i.instructions ?? "")
    .trim()
    .slice(0, 4000);
  if (!name) throw new HttpError(400, "Give the template a name");
  if (instructions.length < 10) throw new HttpError(400, "Say what the note should contain (a sentence or two)");
  const id = crypto.randomUUID();
  const row = await withTenant(db(), ctx.tenantId, async (tx) => {
    const [r] = await tx
      .insert(scribeTemplates)
      .values({ id, tenantId: ctx.tenantId, name, instructions, createdBy: ctx.userId })
      .returning();
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "scribe.template.add",
      targetType: "scribe_template",
      targetId: id,
      detail: { name },
    });
    return r!;
  });
  return json({ template: { id: row.id, name: row.name, instructions: row.instructions } }, 201);
});

/** ?id=... removes a custom template. Notes already written with it keep their text. */
export const DELETE = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const id = new URL(req.url).searchParams.get("id") ?? "";
  assertId(id);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const r = await tx
      .delete(scribeTemplates)
      .where(and(eq(scribeTemplates.tenantId, ctx.tenantId), eq(scribeTemplates.id, id)))
      .returning({ id: scribeTemplates.id });
    if (!r.length) throw new HttpError(404, "Not found");
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "scribe.template.delete",
      targetType: "scribe_template",
      targetId: id,
      detail: {},
    });
  });
  return json({ ok: true });
});
