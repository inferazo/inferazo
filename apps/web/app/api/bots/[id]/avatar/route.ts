import { withTenant } from "@inferazo/db";
import { setBotAvatar } from "@/lib/server/bot-dm";
import { requireBotEditor } from "@/lib/server/bot-ownership";
import { assertId } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/**
 * { avatar: { color: "#rrggbb", glyph: "AB" } | null } — admins, the bot's owner and its editors; null goes back to the
 * one made from the name.
 */
export const PUT = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  await withTenant(db(), ctx.tenantId, (tx) => requireBotEditor(tx, ctx, id));
  const b = await readJson<{ avatar?: unknown }>(req);
  return json({ bot: await setBotAvatar(ctx, id, b.avatar ?? null) });
});
