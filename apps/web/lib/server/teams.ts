import {
  type Access,
  normaliseBot,
  PROPOSAL_SYSTEM,
  type ProposalContext,
  type ProposedBot,
  parseProposal,
  proposalPrompt,
  suggestTeam,
  TEAM_MAX_MEMBERS,
  TEAM_MIN_MEMBERS,
  type TeamProposal,
  teamMap,
} from "@inferazo/bots/web";
import { loadConfig } from "@inferazo/core";
import { bots, logActivity, type Tx, withTenant } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { chatWithUsage, PgSpendMeterFactory } from "./ask-deps";
import { assertKnownScopes, botError, syncBot, toolCatalog } from "./bots";
import type { TenantContext } from "./context";
import { HttpError } from "./http";
import { resolveModel } from "./models";
import { db } from "./services";
import { getSettings } from "./tenants";

/**
 * Teams of bots in the web app: the team map (departments, their lead and bots), "Goal -> team" (a proposal an
 * admin edits and accepts, which creates the bots in the current space) and the lead check for a bot's
 * "Reports to". The hand-offs themselves are in packages/bots/src/team.ts.
 */

export async function teamMapFor(ctx: TenantContext) {
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select({
        id: bots.id,
        name: bots.name,
        department: bots.department,
        teamRole: bots.teamRole,
        leadBotId: bots.leadBotId,
        coordinator: bots.coordinator,
        enabled: bots.enabled,
        profile: bots.profile,
        avatar: bots.avatar,
      })
      .from(bots)
      .where(eq(bots.tenantId, ctx.tenantId)),
  );
  return teamMap(rows);
}

/** "Reports to": a bot of this space, not itself, and no circle (A reports to B reports to A). */
export async function assertLead(tx: Tx, tenantId: string, botId: string | null, leadBotId: string | null) {
  if (!leadBotId) return;
  if (leadBotId === botId) throw new HttpError(400, "A bot cannot report to itself", "invalid");
  const all = await tx.select({ id: bots.id, leadBotId: bots.leadBotId }).from(bots).where(eq(bots.tenantId, tenantId));
  if (!all.some((b) => b.id === leadBotId)) throw new HttpError(400, "That lead bot is not in this space", "invalid");
  const up = new Map(all.map((b) => [b.id, b.leadBotId]));
  let at: string | null | undefined = leadBotId;
  for (let i = 0; at && i < all.length + 1; i++) {
    if (at === botId) throw new HttpError(400, "That would make a circle of leads", "invalid");
    at = up.get(at);
  }
}

async function proposalContext(ctx: TenantContext): Promise<ProposalContext> {
  const existing = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select({
        id: bots.id,
        name: bots.name,
        profile: bots.profile,
        instructions: bots.instructions,
        scopes: bots.scopes,
      })
      .from(bots)
      .where(and(eq(bots.tenantId, ctx.tenantId), eq(bots.enabled, true))),
  );
  const apps = [...new Set((await toolCatalog(ctx.tenantId)).map((t) => t.connector))].sort();
  return { existing: existing as ProposalContext["existing"], apps };
}

/** A proposed team for the goal: from the Ask model, or built from the goal's words when it can't answer. */
export async function proposeTeam(ctx: TenantContext, goalIn: string): Promise<TeamProposal> {
  const goal = goalIn.replace(/\s+/g, " ").trim().slice(0, 1000);
  if (goal.length < 8) throw new HttpError(400, "Write the goal in a sentence", "invalid");
  const c = await proposalContext(ctx);
  try {
    const r = await withTenant(db(), ctx.tenantId, async (tx) =>
      resolveModel(tx, ctx.tenantId, await getSettings(tx, ctx.tenantId), "ask"),
    );
    const res = await chatWithUsage(
      {
        provider: r.provider,
        meter: PgSpendMeterFactory(),
        tenantId: ctx.tenantId,
        pricing: r.pricing,
        metered: r.metered,
        who: { userId: ctx.userId },
      },
      {
        messages: [
          { role: "system", content: PROPOSAL_SYSTEM },
          { role: "user", content: proposalPrompt(goal, c) },
        ],
        maxTokens: 1500,
        temperature: 0,
        noThinking: true,
        signal: AbortSignal.timeout(60_000),
      },
    );
    await withTenant(db(), ctx.tenantId, (tx) =>
      logActivity(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorEmail: ctx.email,
        action: "model.call",
        targetType: "team",
        detail: { use: "team_proposal" },
        model: res.model,
        promptTokens: res.usage.promptTokens,
        completionTokens: res.usage.completionTokens,
        costUsd: res.usage.costUsd ?? 0,
      }),
    );
    return parseProposal(goal, res.text, c);
  } catch (e) {
    ctx.log.info("team proposal from the model failed; suggesting one", { error: (e as Error).message });
    return suggestTeam(goal, c);
  }
}

interface AcceptInput {
  goal?: string;
  department?: string;
  lead?: ProposedBot;
  members?: ProposedBot[];
}

/**
 * Accept an (edited) proposal: the lead becomes a coordinator, the members report to it, all in the department;
 * new bots are created in the current space, existing ones only get their team fields. All or nothing.
 */
export async function acceptTeam(ctx: TenantContext, input: AcceptInput) {
  const members = Array.isArray(input.members) ? input.members : [];
  if (!input.lead) throw new HttpError(400, "The team needs a lead", "invalid");
  if (members.length < TEAM_MIN_MEMBERS || members.length > TEAM_MAX_MEMBERS)
    throw new HttpError(400, `A team has ${TEAM_MIN_MEMBERS} to ${TEAM_MAX_MEMBERS} bots besides its lead`, "invalid");
  const department = String(input.department ?? "").trim();
  const mode = loadConfig().mode;
  const all = [input.lead, ...members];
  const names = all.map((b) =>
    String(b?.name ?? "")
      .trim()
      .toLowerCase(),
  );
  if (new Set(names).size !== names.length)
    throw new HttpError(400, "Two bots in the team have the same name", "invalid");
  const checked = all.map((b, i) => {
    try {
      return {
        existingBotId: b.existingBotId ? String(b.existingBotId) : null,
        def: normaliseBot(
          {
            name: String(b.name ?? ""),
            instructions: String(b.instructions ?? ""),
            scopes: (b.tools ?? {}) as Record<string, Access>,
            department,
            teamRole: String(b.role ?? ""),
            coordinator: i === 0,
          },
          mode,
        ),
      };
    } catch (e) {
      return botError(e);
    }
  });
  for (const c of checked) if (!c.existingBotId) await assertKnownScopes(ctx.tenantId, c.def.scopes ?? {});
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const ids: string[] = [];
    const created: (typeof bots.$inferSelect)[] = [];
    for (const [i, c] of checked.entries()) {
      const lead = i === 0 ? null : ids[0]!;
      const team = {
        department: c.def.department ?? null,
        teamRole: c.def.teamRole ?? "",
        coordinator: i === 0,
        leadBotId: lead,
      };
      if (c.existingBotId) {
        const [r] = await tx
          .update(bots)
          .set({ ...team, updatedAt: new Date() })
          .where(and(eq(bots.tenantId, ctx.tenantId), eq(bots.id, c.existingBotId)))
          .returning({ id: bots.id });
        if (!r) throw new HttpError(400, `${c.def.name} is no longer in this space`, "invalid");
        ids.push(r.id);
        continue;
      }
      const [dup] = await tx
        .select({ id: bots.id })
        .from(bots)
        .where(and(eq(bots.tenantId, ctx.tenantId), eq(bots.name, c.def.name)));
      if (dup) throw new HttpError(409, `A bot called ${c.def.name} already exists`, "exists");
      const [r] = await tx
        .insert(bots)
        .values({
          ...(c.def as any),
          ...team,
          profile: c.def.teamRole ? `${c.def.teamRole} in ${department || "the team"}.` : "",
          id: crypto.randomUUID(),
          tenantId: ctx.tenantId,
          createdBy: ctx.userId,
        })
        .returning();
      created.push(r!);
      ids.push(r!.id);
    }
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "team.create",
      targetType: "bot",
      targetId: ids[0]!,
      detail: {
        department: department || null,
        lead: checked[0]!.def.name,
        members: checked.slice(1).map((c) => c.def.name),
        created: created.length,
        goal: String(input.goal ?? "").slice(0, 300),
      },
    });
    return { ids, created };
  });
  for (const b of out.created) await syncBot(ctx.tenantId, b, ctx.userId);
  return { leadId: out.ids[0]!, botIds: out.ids, created: out.created.length };
}
