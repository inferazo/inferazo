import { botOptionId, DEFAULT_BOT_SCOPES, normaliseBot } from "@inferazo/bots/web";
import { loadConfig } from "@inferazo/core";
import { bots, logActivity, withTenant } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { assertBotModels } from "./bot-ownership";
import { assertCheckerAllowed, assertKnownScopes, assertSharingTargets, botError, syncBot } from "./bots";
import type { TenantContext } from "./context";
import { assertPlanRoomFor } from "./entitlements";
import { db } from "./services";
import { assertLead } from "./teams";

type BotRow = typeof bots.$inferSelect;

/**
 * Make a bot (New Bot, and the import from another assistant): checked like any bot (normaliseBot, known scopes, the
 * plan's room for bots, sharing targets, the lead), logged as bot.create and synced. Returns null when a bot of that
 * name already exists. Admins only: the import (assistant-import.ts) calls it. New Bot's own route (api/bots) also
 * lets members make bots, with the member rules in bot-ownership.ts; keep the admin checks here in step with it.
 */
export async function createBotRecord(
  ctx: TenantContext,
  input: Record<string, unknown>,
  detail: Record<string, unknown> = {},
): Promise<BotRow | null> {
  let b: ReturnType<typeof normaliseBot>;
  try {
    // A new bot can read the workspace's documents unless the request says what it may reach.
    b = normaliseBot(
      { ...input, scopes: input?.scopes ?? { ...DEFAULT_BOT_SCOPES } } as Parameters<typeof normaliseBot>[0],
      loadConfig().mode,
    );
  } catch (e) {
    botError(e);
  }
  await assertKnownScopes(ctx.tenantId, b.scopes ?? {});
  await assertCheckerAllowed(ctx.tenantId, b.checkerModel ?? null);
  await assertPlanRoomFor(ctx.tenantId, "bots");
  const row = await withTenant(db(), ctx.tenantId, async (tx) => {
    await assertBotModels(tx, ctx, { model: botOptionId(b), backupModel: b.backupModel });
    await assertSharingTargets(tx, ctx.tenantId, b.access);
    await assertLead(tx, ctx.tenantId, null, b.leadBotId ?? null);
    const [exists] = await tx
      .select({ id: bots.id })
      .from(bots)
      .where(and(eq(bots.tenantId, ctx.tenantId), eq(bots.name, b.name)));
    if (exists) return null;
    const [r] = await tx
      .insert(bots)
      .values({ id: crypto.randomUUID(), tenantId: ctx.tenantId, createdBy: ctx.userId, ...b } as any)
      .returning();
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "bot.create",
      targetType: "bot",
      targetId: r!.id,
      detail: {
        name: b.name,
        scopes: b.scopes,
        sendCapPerDay: b.sendCapPerDay,
        model: botOptionId(b) ?? "workspace default",
        ...detail,
      },
    });
    return r!;
  });
  if (row) await syncBot(ctx.tenantId, row, ctx.userId);
  return row;
}
