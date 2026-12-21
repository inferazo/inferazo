import { accessSubject, getBot, getSkill, knowledgeFor, SkillError, setBotSkill } from "@inferazo/bots/web";
import { withTenant } from "@inferazo/db";
import { isAdminRole, logSkill } from "@/lib/server/agent-skills";
import { botRoleOf, requireBotEditor } from "@/lib/server/bot-ownership";
import { assertId } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, notFound, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** A bot's Knowledge tab: every skill it could use, grouped by where it comes from, with its switch. */
export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const bot = await getBot(tx, ctx.tenantId, id);
    if (!bot) return null;
    const who = await accessSubject(tx, ctx.tenantId, ctx.userId, ctx.role);
    return {
      skills: await knowledgeFor(tx, ctx.tenantId, id, ctx.userId),
      canEdit: isAdminRole(ctx) || botRoleOf(bot, ctx, who.groupIds) !== null,
    };
  });
  if (!out) throw notFound();
  return json({ skills: out.skills, canEdit: out.canEdit });
});

/**
 * Switch one skill on or off for this bot ({key, enabled}). Admins, the bot's owner and its editors; a person's own
 * skill only by its owner.
 */
export const PUT = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  const input = await readJson<{ key?: unknown; enabled?: unknown }>(req);
  const key = String(input.key ?? "");
  if (!key || key.length > 120 || typeof input.enabled !== "boolean") throw new HttpError(400, "Give key and enabled");
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await requireBotEditor(tx, ctx, id);
    // "taught:<id>" (a taught task or site playbook) is checked by setBotSkill: this bot's or the workspace's.
    if (!key.startsWith("builtin:") && !key.startsWith("taught:")) {
      const row = /^[0-9a-f-]{36}$/i.test(key) ? await getSkill(tx, ctx.tenantId, key) : undefined;
      if (!row) throw notFound();
      if (row.scope === "personal" && row.ownerUserId !== ctx.userId)
        throw new HttpError(403, "Only its owner can switch on a person's own skill", "forbidden");
    }
    try {
      await setBotSkill(tx, ctx.tenantId, id, key, input.enabled as boolean, ctx.userId);
    } catch (e) {
      if (e instanceof SkillError) throw notFound();
      throw e;
    }
    await logSkill(tx, ctx, "skill.toggle", id, { skillKey: key, enabled: input.enabled, botId: id });
  });
  return json({ ok: true });
});
