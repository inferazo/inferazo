import {
  BUILTIN_SKILLS,
  composeSkillMd,
  insertSkill,
  listSkillRows,
  SKILL_LIMITS,
  skillFromText,
} from "@inferazo/bots/web";
import { withTenant } from "@inferazo/db";
import { isAdminRole, logSkill, skillErr, skillPlace, skillView } from "@/lib/server/agent-skills";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/** The Skills page: built-in skills, the workspace's, the person's own, and (admins) every bot's own. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const admin = isAdminRole(ctx);
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    listSkillRows(tx, ctx.tenantId, { userId: ctx.userId, isAdmin: admin }),
  );
  return json({
    builtin: BUILTIN_SKILLS.map((s) => ({
      key: s.key,
      name: s.name,
      description: s.description,
      category: s.category,
      files: s.files.map((f) => ({ path: f.path, size: f.size })),
    })),
    skills: rows.map((r) => skillView(r, ctx)),
    canManage: admin,
    limits: SKILL_LIMITS,
  });
});

/**
 * Write a skill: {scope: personal | workspace | bot, botId?, body} (a whole SKILL.md) or
 * {scope, botId?, name, description, instructions}. Members add their own; admins add workspace and bot skills.
 */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const input = await readJson<Record<string, unknown>>(req);
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const place = await skillPlace(tx, ctx, input);
    try {
      const body =
        typeof input.body === "string"
          ? input.body
          : composeSkillMd({
              name: String(input.name ?? ""),
              description: String(input.description ?? ""),
              instructions: String(input.instructions ?? ""),
            });
      const d = skillFromText(body);
      const row = await insertSkill(tx, ctx.tenantId, d, {
        ...place,
        origin: { kind: "manual" },
        createdBy: ctx.userId,
      });
      await logSkill(tx, ctx, "skill.create", row.id, { name: row.name, skillScope: row.scope, origin: "manual" });
      return row;
    } catch (e) {
      skillErr(e);
    }
  });
  return json({ skill: skillView(out, ctx) }, 201);
});
