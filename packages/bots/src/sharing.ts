/**
 * Bot sharing: who may use a bot, whether its conversation is one per person or one for everyone, its thinking level
 * and the short description other bots read about it. The same access rule is also a database trigger on bot_runs
 * (check_bot_run_access, packages/db/src/functions.sql), so a route that forgets the check still can't start a run.
 */
import { type BotAccess, type bots, member, scimGroupMembers, scimUsers, type Tx } from "@inferazo/db";
import { type LocalServerKind, noThinkingFields } from "@inferazo/models";
import { and, eq, inArray } from "drizzle-orm";

type BotRow = typeof bots.$inferSelect;

export const THINKING_LEVELS = ["off", "low", "high"] as const;
export type Thinking = (typeof THINKING_LEVELS)[number];
export const CONVERSATION_MODES = ["private", "shared"] as const;
export type ConversationMode = (typeof CONVERSATION_MODES)[number];

export class BotSharingError extends Error {}
/** The person may not use this bot (HTTP 403). */
export class BotAccessError extends Error {
  constructor(name: string) {
    super(`You don't have access to ${name}. Ask an admin to share it with you.`);
  }
}

export interface SharingInput {
  access?: unknown;
  conversations?: unknown;
  thinking?: unknown;
  profile?: unknown;
}
export interface Sharing {
  access: BotAccess;
  conversations: ConversationMode;
  thinking: Thinking | null;
  profile: string;
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const ids = (v: unknown, what: string): string[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > 500 || v.some((x) => typeof x !== "string" || !ID.test(x)))
    throw new BotSharingError(`${what}: a list of ids`);
  return [...new Set(v as string[])];
};

/** Validate and normalise the sharing part of a bot definition. Missing fields get the defaults. */
export function normaliseSharing(input: SharingInput): Sharing {
  const a = (input.access ?? { mode: "everyone" }) as Record<string, unknown>;
  if (typeof a !== "object" || (a.mode !== "everyone" && a.mode !== "selected"))
    throw new BotSharingError("Who can use it: everyone or selected people");
  const access: BotAccess =
    a.mode === "everyone"
      ? { mode: "everyone" }
      : { mode: "selected", userIds: ids(a.userIds, "People"), groupIds: ids(a.groupIds, "Groups") };
  const conversations = (input.conversations ?? "private") as ConversationMode;
  if (!CONVERSATION_MODES.includes(conversations)) throw new BotSharingError("Conversations: private or shared");
  const thinking = (input.thinking || null) as Thinking | null;
  if (thinking !== null && !THINKING_LEVELS.includes(thinking)) throw new BotSharingError("Thinking: off, low or high");
  const profile = String(input.profile ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (profile.length > 300) throw new BotSharingError("How other bots see it: up to 300 characters");
  return { access, conversations, thinking, profile };
}

/** The pure rule (also what the database trigger does). Owners and admins always may. */
export function accessAllows(
  access: BotAccess | null | undefined,
  who: { userId: string; role?: string | null; groupIds?: readonly string[] },
): boolean {
  if (!access || access.mode !== "selected") return true;
  if (who.role === "owner" || who.role === "admin") return true;
  if (access.userIds?.includes(who.userId)) return true;
  return (access.groupIds ?? []).some((g) => who.groupIds?.includes(g));
}

/** The SCIM groups a person is in (ids of scim_groups). */
export async function groupsOf(tx: Tx, tenantId: string, userId: string): Promise<string[]> {
  const rows = await tx
    .select({ groupId: scimGroupMembers.groupId })
    .from(scimGroupMembers)
    .innerJoin(
      scimUsers,
      and(eq(scimUsers.tenantId, scimGroupMembers.tenantId), eq(scimUsers.id, scimGroupMembers.scimUserId)),
    )
    .where(and(eq(scimGroupMembers.tenantId, tenantId), eq(scimUsers.userId, userId)));
  return rows.map((r) => r.groupId);
}

/** Who is asking, loaded once per request and reused for every bot. A person who is not a member may use nothing. */
export async function accessSubject(tx: Tx, tenantId: string, userId: string, role?: string | null) {
  let r = role;
  if (r === undefined) {
    const [m] = await tx
      .select({ role: member.role })
      .from(member)
      .where(and(eq(member.organizationId, tenantId), eq(member.userId, userId)));
    r = m?.role ?? null;
  }
  const admin = r === "owner" || r === "admin";
  return { userId, role: r, groupIds: admin ? [] : await groupsOf(tx, tenantId, userId) };
}

/** Whether this person may use this bot (talk to it, @mention it, run it). */
export async function mayUseBot(
  tx: Tx,
  tenantId: string,
  bot: Pick<BotRow, "access">,
  userId: string,
  role?: string | null,
): Promise<boolean> {
  if (!bot.access || bot.access.mode !== "selected") return true;
  if (role === "owner" || role === "admin") return true;
  return accessAllows(bot.access, await accessSubject(tx, tenantId, userId, role));
}

/** Everyone who may use a selected-people bot besides admins: the listed people and the members of the listed groups. */
export async function accessUserIds(tx: Tx, tenantId: string, access: BotAccess): Promise<string[]> {
  const out = new Set(access.userIds ?? []);
  if (access.groupIds?.length) {
    const rows = await tx
      .select({ userId: scimUsers.userId })
      .from(scimGroupMembers)
      .innerJoin(
        scimUsers,
        and(eq(scimUsers.tenantId, scimGroupMembers.tenantId), eq(scimUsers.id, scimGroupMembers.scimUserId)),
      )
      .where(and(eq(scimGroupMembers.tenantId, tenantId), inArray(scimGroupMembers.groupId, access.groupIds)));
    for (const r of rows) out.add(r.userId);
  }
  return [...out];
}

/**
 * A bot's thinking level as the model server's request fields. Nothing is sent when the level is unset (the model's
 * default). OpenRouter takes its unified `reasoning` object. Local servers: off uses the same fields as every other
 * no-thinking call (noThinkingFields in @inferazo/models: the chat-template switch for vLLM and llama.cpp, plus
 * reasoning_effort only on Ollama, since other servers may answer 400 to it); low and high switch the template's
 * thinking on, and Ollama also gets the effort.
 */
export function thinkingParams(
  level: string | null | undefined,
  kind: "openrouter" | LocalServerKind,
): Record<string, unknown> {
  if (level !== "off" && level !== "low" && level !== "high") return {};
  if (kind === "openrouter")
    return { reasoning: level === "off" ? { effort: "none", exclude: true } : { effort: level } };
  if (level === "off") return noThinkingFields(kind);
  return {
    chat_template_kwargs: { enable_thinking: true },
    ...(kind === "ollama" ? { reasoning_effort: level } : {}),
  };
}

/**
 * The block a bot reads about the other bots it works beside ("how other bots see it"). Empty when alone. With
 * bots.ask (team.ts) it asks the better-fitting bot itself; without it (the request went too deep, or this run may
 * not ask) it suggests the person asks @name.
 */
export function colleaguesBlock(others: { name: string; profile?: string | null }[], canAsk = false): string {
  if (!others.length) return "";
  return [
    "",
    "",
    canAsk
      ? "Other bots in this office. When one of them is the better fit (for example one with a computer for a site you can't read), ask it yourself with bots.ask and carry on with its answer; never tell the person to ask it, and never say you can't message other bots:"
      : "Other bots in this office (you can't ask them from here; when one of them is the better fit, say so and suggest the person asks @name):",
    ...others.slice(0, 12).map((o) => `- @${o.name}${o.profile ? `: ${o.profile.slice(0, 300)}` : ""}`),
  ].join("\n");
}
