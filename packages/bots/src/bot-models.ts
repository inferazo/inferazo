/**
 * A model per bot and per routine (gap list #1, 18 Dec 2026). Rakazo and OpenMausBot let each bot (Rakazo: each
 * routine too) run on its own model; Grok Bot has no picker. A bot's model is stored as before (bots.model +
 * bots.model_source_id; both null = the workspace default), a routine's override and a bot's own backup as model option
 * ids ("<sourceId|builtin>::<model>", model-chain.ts). Every pick must be a model the "bots" use may call, so on-prem
 * a cloud model is only possible where an admin allowed OpenRouter for bots; a member's bot may only use the models
 * the admin allowed members (tenant_settings.member_bot_models). Metering and spending limits already follow the model
 * that actually answers (broker.ts prices and reserves per target), so a picked model is billed as itself.
 */
import type { AppConfig } from "@inferazo/core";
import { member, routines, type Tx, tenantSettings } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { modelChain, modelOptions, optionId, savedFallbacks } from "./model-chain";
import { type ModelTarget, resolveBotModel } from "./model-target";

/** The option id of a bot's own model, or null for the workspace default. A source without a model is its default. */
export function botOptionId(bot: { model?: string | null; modelSourceId?: string | null }): string | null {
  if (!bot.model) return null;
  return optionId(bot.modelSourceId ?? null, bot.model);
}

/** "<sourceId|builtin>::<model>" -> its parts; null when it is not an option id. */
export function parseOptionId(id: string): { sourceId: string | null; model: string } | null {
  const i = id.indexOf("::");
  if (i <= 0 || i === id.length - 2) return null;
  const src = id.slice(0, i);
  return { sourceId: src === "builtin" ? null : src, model: id.slice(i + 2) };
}

/** The models members may pick for their own bots: null = every model allowed for bots. */
export async function memberBotModels(tx: Tx, tenantId: string): Promise<string[] | null> {
  const [s] = await tx
    .select({ m: tenantSettings.memberBotModels })
    .from(tenantSettings)
    .where(eq(tenantSettings.tenantId, tenantId));
  return Array.isArray(s?.m) ? s.m.filter((x): x is string => typeof x === "string") : null;
}

/** Whether this person is an owner or admin of the workspace (a removed person is not). */
export async function isWorkspaceAdmin(tx: Tx, tenantId: string, userId: string | null): Promise<boolean> {
  if (!userId) return false;
  const [m] = await tx
    .select({ role: member.role })
    .from(member)
    .where(and(eq(member.organizationId, tenantId), eq(member.userId, userId)));
  return m?.role === "owner" || m?.role === "admin";
}

/**
 * The models to try for one model call of a run, in order: the routine's own model when the run came from a routine
 * with one, else the bot's; then the bot's own backup; then the workspace's backups for bots. A member's bot whose pick
 * is no longer on the members' list (or no longer allowed for bots at all) falls back to the workspace default, so an
 * admin's later restriction takes effect at the next call without editing every bot.
 */
export async function botModelChain(
  tx: Tx,
  cfg: AppConfig,
  tenantId: string,
  bot: {
    model: string | null;
    modelSourceId: string | null;
    backupModel?: string | null;
    createdBy: string;
  },
  routineId?: string | null,
): Promise<ModelTarget[]> {
  let routinePick: string | null = null;
  if (routineId) {
    const [r] = await tx
      .select({ model: routines.model })
      .from(routines)
      .where(and(eq(routines.tenantId, tenantId), eq(routines.id, routineId)));
    routinePick = r?.model ?? null;
  }
  const allowed = new Set((await modelOptions(tx, cfg, tenantId, "bots")).map((o) => o.id));
  // The members' list (if the admin set one) holds only for a bot whose owner is not an owner or admin.
  const list = await memberBotModels(tx, tenantId);
  const members = list === null || (await isWorkspaceAdmin(tx, tenantId, bot.createdBy)) ? null : list;
  const usable = (id: string | null | undefined): id is string =>
    !!id && allowed.has(id) && (members === null || members.includes(id));
  let target: { model: string | null; modelSourceId: string | null } = { model: null, modelSourceId: null };
  const botPick = botOptionId(bot);
  // A routine's model is set by an admin (routines are admins' to change), so only "allowed for bots" applies to it.
  if (routinePick && allowed.has(routinePick)) {
    const p = parseOptionId(routinePick);
    if (p) target = { model: p.model, modelSourceId: p.sourceId };
  } else if (usable(botPick)) target = { model: bot.model, modelSourceId: bot.modelSourceId };
  else if (members === null && (bot.model || bot.modelSourceId))
    // A bot not held to the members' list, set through the API before the picker (a model the options don't list,
    // or a source that was switched off), keeps its old behaviour: resolveBotModel uses it or says why it can't.
    target = { model: bot.model, modelSourceId: bot.modelSourceId };
  const primary = await resolveBotModel(tx, cfg, tenantId, target);
  const first = usable(bot.backupModel) ? [bot.backupModel] : [];
  return modelChain(tx, cfg, tenantId, "bots", primary, first);
}

/** The workspace's backups for bots, for showing next to a bot's own backup. */
export const workspaceBotBackups = (tx: Tx, tenantId: string) => savedFallbacks(tx, tenantId, "bots");
