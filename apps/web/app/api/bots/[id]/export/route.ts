import { logActivity, withTenant } from "@inferazo/db";
import { assertId } from "@/lib/server/bots";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle } from "@/lib/server/http";
import { botAsTemplate, botFile } from "@/lib/server/library-catalog";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/**
 * Download a bot as a file (inferazo.bot/1 JSON): its job, limits, picture, its own skills and scheduled routines.
 * No apps, keys, memory or conversations. Import it on another install from Library → Import a bot file.
 */
export const GET = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const { id } = await params;
  assertId(id);
  const tpl = await withTenant(db(), ctx.tenantId, async (tx) => {
    const t = await botAsTemplate(tx, ctx.tenantId, id);
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "library.export",
      targetType: "bot",
      targetId: id,
      detail: { name: t.name },
    });
    return t;
  });
  const name =
    tpl.name
      .replace(/[^A-Za-z0-9 _-]+/g, "")
      .replace(/\s+/g, "-")
      .toLowerCase() || "bot";
  return new Response(JSON.stringify(botFile(tpl), null, 2), {
    headers: {
      "content-type": "application/json",
      "content-disposition": `attachment; filename="${name}.inferazo-bot.json"`,
      "cache-control": "no-store",
    },
  });
});
