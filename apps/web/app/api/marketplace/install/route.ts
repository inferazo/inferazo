import { withTenant } from "@inferazo/db";
import { syncBot } from "@/lib/server/bots";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { installBot, installSkill, recordInstall } from "@/lib/server/library-catalog";
import { db } from "@/lib/server/services";
import { resolveItem } from "../shared";

export const dynamic = "force-dynamic";

/** Install = copy into the workspace ({key}). Admins only. Routine templates install from the Routines gallery. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const input = await readJson<{ key?: unknown }>(req);
  const key = String(input.key ?? "");
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const r = await resolveItem(tx, ctx.tenantId, key, true);
    const t = r.template;
    if (t.bot) {
      const b = await installBot(tx, ctx, t.bot, key);
      const id = await recordInstall(tx, ctx, { itemKey: key, kind: "bot", name: b.name, added: b.added });
      return { installId: id, botId: b.botId, added: b.added };
    }
    if (t.skill) {
      const added = await installSkill(tx, ctx, t.skill, key);
      return { installId: await recordInstall(tx, ctx, { itemKey: key, kind: "skill", name: t.name, added }), added };
    }
    throw new HttpError(422, "Nothing to install in this item");
  });
  if ("botId" in out && out.botId) {
    const { getBot } = await import("@inferazo/bots/web");
    const bot = await withTenant(db(), ctx.tenantId, (tx) => getBot(tx, ctx.tenantId, out.botId!));
    if (bot) await syncBot(ctx.tenantId, bot, ctx.userId);
  }
  return json(out, 201);
});
