import {
  accessAllows,
  accessSubject,
  botOptionId,
  getBot,
  isWorkspaceAdmin,
  mayUseBot,
  normaliseBot,
} from "@inferazo/bots/web";
import { loadConfig } from "@inferazo/core";
import { botRuns, bots, deleteAllMemories, logActivity, memoryPrefs, withTenant } from "@inferazo/db";
import { and, desc, eq, ne } from "drizzle-orm";
import {
  assertBotModels,
  assertCanEditBot,
  assertMemberCeiling,
  type BotFields,
  botRoleOf,
  normaliseEditors,
  withOwnerAndEditors,
} from "@/lib/server/bot-ownership";
import {
  assertCheckerAllowed,
  assertId,
  assertKnownScopes,
  assertMayUse,
  assertSharingTargets,
  botError,
  dropBot,
  syncBot,
} from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, notFound, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";
import { assertLead } from "@/lib/server/teams";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const bot = await getBot(tx, ctx.tenantId, id);
    if (!bot) return null;
    await assertMayUse(tx, ctx, bot);
    const runs = await tx
      .select({
        id: botRuns.id,
        trigger: botRuns.trigger,
        status: botRuns.status,
        input: botRuns.input,
        result: botRuns.result,
        error: botRuns.error,
        toolCalls: botRuns.toolCalls,
        modelCalls: botRuns.modelCalls,
        costUsd: botRuns.costUsd,
        createdAt: botRuns.createdAt,
        startedAt: botRuns.startedAt,
        finishedAt: botRuns.finishedAt,
      })
      .from(botRuns)
      .where(and(eq(botRuns.tenantId, ctx.tenantId), eq(botRuns.botId, id)))
      .orderBy(desc(botRuns.createdAt))
      .limit(30);
    return { bot, runs };
  });
  if (!out) throw notFound();
  return json(out);
});

/**
 * Change a bot: admins, its owner and the people who can edit it (bot-ownership.ts). Only the owner or an admin
 * changes who can edit it. A member's change can't give the bot more than the member has.
 */
export const PATCH = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  const input = await readJson<any>(req);
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const bot = await getBot(tx, ctx.tenantId, id);
    if (!bot) return null;
    const who = await accessSubject(tx, ctx.tenantId, ctx.userId, ctx.role);
    if (!accessAllows(bot.access, who)) return null;
    const role = botRoleOf(bot, ctx, who.groupIds);
    assertCanEditBot(role);
    let b: ReturnType<typeof normaliseBot>;
    let editors = bot.editors;
    try {
      b = normaliseBot({ ...bot, ...input }, loadConfig().mode);
      if (input?.editors !== undefined) {
        if (role === "editor") throw new HttpError(403, "Only the bot's owner or an admin can change who can edit it");
        editors = normaliseEditors(input.editors);
      }
    } catch (e) {
      botError(e);
    }
    const ownerMember = !(await isWorkspaceAdmin(tx, ctx.tenantId, bot.createdBy));
    b.access = withOwnerAndEditors(b.access, ownerMember ? bot.createdBy : null, editors);
    await assertKnownScopes(ctx.tenantId, b.scopes ?? {});
    await assertCheckerAllowed(ctx.tenantId, b.checkerModel ?? null);
    await assertBotModels(
      tx,
      ctx,
      { model: botOptionId(b), backupModel: b.backupModel },
      { model: botOptionId(bot), backupModel: bot.backupModel },
    );
    await assertMemberCeiling(tx, ctx, b as BotFields, bot as BotFields);
    await assertSharingTargets(tx, ctx.tenantId, b.access);
    await assertSharingTargets(tx, ctx.tenantId, { mode: "selected", ...editors });
    await assertLead(tx, ctx.tenantId, id, b.leadBotId ?? null);
    const [dup] = await tx
      .select({ id: bots.id })
      .from(bots)
      .where(and(eq(bots.tenantId, ctx.tenantId), eq(bots.name, b.name), ne(bots.id, id)));
    if (dup) return "exists" as const;
    const [r] = await tx
      .update(bots)
      .set({ ...(b as any), editors, updatedAt: new Date() })
      .where(and(eq(bots.tenantId, ctx.tenantId), eq(bots.id, id)))
      .returning();
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "bot.update",
      targetType: "bot",
      targetId: id,
      detail: {
        name: b.name,
        scopes: b.scopes,
        approvalEffects: b.approvalEffects,
        sendCapPerDay: b.sendCapPerDay,
        sharing: {
          access: b.access.mode,
          people: b.access.userIds?.length ?? 0,
          groups: b.access.groupIds?.length ?? 0,
          conversations: b.conversations,
          thinking: b.thinking ?? "default",
          editors: (editors.userIds?.length ?? 0) + (editors.groupIds?.length ?? 0),
        },
        model: botOptionId(b) ?? "workspace default",
        backupModel: b.backupModel ?? null,
        role,
      },
    });
    return r!;
  });
  if (!out) throw notFound();
  if (out === "exists") return json({ error: "A bot with that name already exists", code: "exists" }, 409);
  await syncBot(ctx.tenantId, out, ctx.userId);
  return json({ bot: out });
});

/** Delete a bot: admins, or the bot's owner. */
export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  const ok = await withTenant(db(), ctx.tenantId, async (tx) => {
    const cur = await getBot(tx, ctx.tenantId, id);
    if (!cur) return false;
    const role = botRoleOf(cur, ctx);
    if (role !== "admin" && role !== "owner") {
      if (!(await mayUseBot(tx, ctx.tenantId, cur, ctx.userId, ctx.role))) return false;
      throw new HttpError(403, "Only the bot's owner or an admin can delete it", "forbidden");
    }
    const [r] = await tx
      .delete(bots)
      .where(and(eq(bots.tenantId, ctx.tenantId), eq(bots.id, id)))
      .returning();
    if (r) {
      // The bot's own memory goes with it.
      await deleteAllMemories(tx, ctx.tenantId, { type: "bot", id });
      await tx
        .delete(memoryPrefs)
        .where(
          and(eq(memoryPrefs.tenantId, ctx.tenantId), eq(memoryPrefs.ownerType, "bot"), eq(memoryPrefs.ownerId, id)),
        );
    }
    if (r)
      await logActivity(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorEmail: ctx.email,
        action: "bot.delete",
        targetType: "bot",
        targetId: id,
        detail: { name: r.name },
      });
    return !!r;
  });
  if (!ok) throw notFound();
  await dropBot(ctx.tenantId, id);
  return json({ ok: true });
});
