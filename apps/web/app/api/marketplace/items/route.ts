import { libraryItems, logActivity, withTenant } from "@inferazo/db";
import { assertId } from "@/lib/server/bots";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { botAsTemplate } from "@/lib/server/library-catalog";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/**
 * "Share as template": a bot's job, its own skills and its scheduled routines (never its apps, keys, memory or
 * conversations) become a Library item. It waits for an admin's approval before others see it. Admins share bots
 * (only they can open a bot's settings).
 */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const input = await readJson<{ botId?: unknown; description?: unknown; category?: unknown }>(req);
  const botId = String(input.botId ?? "");
  assertId(botId);
  const row = await withTenant(db(), ctx.tenantId, async (tx) => {
    const tpl = await botAsTemplate(tx, ctx.tenantId, botId);
    const [r] = await tx
      .insert(libraryItems)
      .values({
        id: crypto.randomUUID(),
        tenantId: ctx.tenantId,
        kind: "bot",
        source: "workspace",
        name: tpl.name,
        description: String(input.description ?? "").slice(0, 500) || tpl.instructions.slice(0, 200),
        category: String(input.category ?? "Shared").slice(0, 60) || "Shared",
        payload: tpl as unknown as Record<string, unknown>,
        status: "pending",
        submittedBy: ctx.userId,
      })
      .returning();
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "library.share",
      targetType: "library_item",
      targetId: r!.id,
      detail: { name: tpl.name, botId },
    });
    return r!;
  });
  return json({ item: { key: `workspace:${row.id}`, id: row.id, status: row.status } }, 201);
});
