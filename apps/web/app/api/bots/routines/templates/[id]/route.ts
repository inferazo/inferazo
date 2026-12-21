import { getBot } from "@inferazo/bots/web";
import { withTenant } from "@inferazo/db";
import { assertId, syncBot } from "@/lib/server/bots";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { useTemplate } from "@/lib/server/routines";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/**
 * Use a template: { botId? (add to this bot; omitted = create the template's bot), answers?, timezone? }. The
 * routine is created paused.
 */
export const POST = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const { id } = await params;
  assertId(id);
  const input = await readJson<{ botId?: string | null; answers?: Record<string, string>; timezone?: string }>(req);
  if (input.botId) assertId(input.botId);
  const out = await withTenant(db(), ctx.tenantId, (tx) => useTemplate(tx, ctx, id, input));
  if (out.bot) {
    const row = await withTenant(db(), ctx.tenantId, (tx) => getBot(tx, ctx.tenantId, out.bot!.id));
    if (row) await syncBot(ctx.tenantId, row, ctx.userId);
  }
  return json(out, 201);
});
