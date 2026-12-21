import { accessAllows, accessSubject, botOptionId, DEFAULT_BOT_SCOPES, normaliseBot } from "@inferazo/bots/web";
import { loadConfig } from "@inferazo/core";
import { botApprovals, botRuns, bots, logActivity, routines, withTenant } from "@inferazo/db";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  assertBotModels,
  assertMemberCeiling,
  type BotFields,
  botRoleOf,
  canCreateBots,
  memberDefaultScopes,
  normaliseEditors,
  ownerNames,
  withOwnerAndEditors,
} from "@/lib/server/bot-ownership";
import {
  assertCheckerAllowed,
  assertKnownScopes,
  assertSharingTargets,
  botError,
  isAdmin,
  syncBot,
  toolCatalog,
} from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { assertPlanRoomFor } from "@/lib/server/entitlements";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { routineWhen } from "@/lib/server/routines";
import { db } from "@/lib/server/services";
import { assertLead } from "@/lib/server/teams";

export const dynamic = "force-dynamic";

/**
 * Every member sees the bots they may use (Sharing: everyone, or selected people and groups); admins see every bot.
 * Each bot says what this person may do with it (myRole: admin, owner, editor or user) and whether it is someone's
 * private bot (only its owner may use it), so the sidebar can leave other people's private bots out for admins.
 */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const who = await accessSubject(tx, ctx.tenantId, ctx.userId, ctx.role);
    const list = (await tx.select().from(bots).where(eq(bots.tenantId, ctx.tenantId)).orderBy(bots.name)).filter((b) =>
      accessAllows(b.access, who),
    );
    const owners = await ownerNames(tx, ctx.tenantId, [...new Set(list.map((b) => b.createdBy))]);
    const waiting = await tx
      .select({ botId: botApprovals.botId, n: sql<number>`count(*)::int` })
      .from(botApprovals)
      .where(and(eq(botApprovals.tenantId, ctx.tenantId), eq(botApprovals.status, "pending")))
      .groupBy(botApprovals.botId);
    const sched = await tx
      .select({
        botId: routines.botId,
        name: routines.name,
        trigger: routines.trigger,
        cron: routines.cron,
        timezone: routines.timezone,
        nightOnly: routines.nightOnly,
      })
      .from(routines)
      .where(and(eq(routines.tenantId, ctx.tenantId), eq(routines.enabled, true)));
    const last = await tx
      .selectDistinctOn([botRuns.botId], {
        botId: botRuns.botId,
        status: botRuns.status,
        createdAt: botRuns.createdAt,
      })
      .from(botRuns)
      .where(eq(botRuns.tenantId, ctx.tenantId))
      .orderBy(botRuns.botId, desc(botRuns.createdAt));
    const canCreate = await canCreateBots(tx, ctx);
    const rows = list.map((b) => ({
      ...b,
      myRole: botRoleOf(b, ctx, who.groupIds) ?? "user",
      ownerName: owners.get(b.createdBy) ?? null,
      // Someone else's private bot (only its owner may use it): admins see it on All bots, not in their sidebar.
      othersPrivate:
        b.access.mode === "selected" &&
        !b.access.groupIds?.length &&
        b.access.userIds?.length === 1 &&
        b.access.userIds[0] !== ctx.userId,
      waiting: waiting.find((w) => w.botId === b.id)?.n ?? 0,
      routines: sched.filter((s) => s.botId === b.id).map((s) => ({ name: s.name, when: routineWhen(s) })),
      lastRun: last.find((l) => l.botId === b.id) ?? null,
    }));
    return { rows, canCreate };
  });
  return json({
    bots: out.rows,
    tools: await toolCatalog(ctx.tenantId),
    // canEdit: an admin (every bot); a member edits the bots whose myRole is owner or editor.
    canEdit: isAdmin(ctx),
    canCreate: out.canCreate,
  });
});

/**
 * New Bot. Admins always; members when the workspace lets everyone make bots (Settings → Bots). A member's bot is
 * private to them unless the request shares it, and gets no more than the member has (bot-ownership.ts).
 */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const admin = isAdmin(ctx);
  if (!admin && !(await withTenant(db(), ctx.tenantId, (tx) => canCreateBots(tx, ctx))))
    throw new HttpError(403, "Only admins can make bots in this workspace", "forbidden");
  const input = await readJson<any>(req);
  let b: ReturnType<typeof normaliseBot>;
  let editors: ReturnType<typeof normaliseEditors>;
  try {
    // A new bot can read the workspace's documents unless the request says what it may reach. A member's starts
    // with what they may give it, and private to them.
    const scopes = input?.scopes ?? (admin ? { ...DEFAULT_BOT_SCOPES } : await memberDefaultScopes(ctx.tenantId));
    b = normaliseBot(
      { ...input, scopes, access: input?.access ?? (admin ? undefined : { mode: "selected", userIds: [ctx.userId] }) },
      loadConfig().mode,
    );
    editors = normaliseEditors(input?.editors);
  } catch (e) {
    botError(e);
  }
  b.access = withOwnerAndEditors(b.access, admin ? null : ctx.userId, editors);
  await assertKnownScopes(ctx.tenantId, b.scopes ?? {});
  await assertCheckerAllowed(ctx.tenantId, b.checkerModel ?? null);
  await assertPlanRoomFor(ctx.tenantId, "bots");
  const row = await withTenant(db(), ctx.tenantId, async (tx) => {
    await assertBotModels(tx, ctx, { model: botOptionId(b), backupModel: b.backupModel });
    await assertMemberCeiling(tx, ctx, b as BotFields, null);
    await assertSharingTargets(tx, ctx.tenantId, b.access);
    await assertSharingTargets(tx, ctx.tenantId, { mode: "selected", ...editors });
    await assertLead(tx, ctx.tenantId, null, b.leadBotId ?? null);
    const [exists] = await tx
      .select({ id: bots.id })
      .from(bots)
      .where(and(eq(bots.tenantId, ctx.tenantId), eq(bots.name, b.name)));
    if (exists) return null;
    const [r] = await tx
      .insert(bots)
      .values({ id: crypto.randomUUID(), tenantId: ctx.tenantId, createdBy: ctx.userId, ...b, editors } as any)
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
        byMember: !admin,
      },
    });
    return r!;
  });
  if (!row) return json({ error: "A bot with that name already exists", code: "exists" }, 409);
  await syncBot(ctx.tenantId, row, ctx.userId);
  return json({ bot: row }, 201);
});
