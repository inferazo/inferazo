/**
 * Database operations shared by the web app (people) and the worker (bots). Every function takes a
 * transaction already scoped with withTenant(), and filters by tenant_id as well (RLS is the backstop).
 */

import {
  approvalRules,
  botApprovals,
  botCalls,
  botJobs,
  botRuns,
  bots,
  logActivity,
  roomMessages,
  rooms,
  type routines,
  type Tx,
} from "@inferazo/db";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { modeRefusal, ruleSentence, SUGGEST_AFTER, safetyCheck, suggestionKey } from "./approval-rules";
import { parseOptionId } from "./bot-models";
import { isNight, nextCronTime, nextNightStart } from "./cron";
import { applyDraftEdits, DraftEditError, draftOf } from "./drafts";
import { effectiveApprovalEffects } from "./policy";
import { BotAccessError, BotSharingError, mayUseBot, normaliseSharing, type Sharing } from "./sharing";
import { activeChildRuns, teamRunEnded } from "./team";
import { EFFECTS } from "./types";

export const ROOM_CHANNEL = "iz_room";
export const JOB_CHANNEL = "iz_bot_jobs";

export type Bot = typeof bots.$inferSelect;
export type Run = typeof botRuns.$inferSelect;
export type Routine = typeof routines.$inferSelect;
export type Room = typeof rooms.$inferSelect;
export type RoomMessage = typeof roomMessages.$inferSelect;

export class BotInputError extends Error {}

export interface BotInput {
  name: string;
  instructions: string;
  model?: string | null;
  modelSourceId?: string | null;
  /** The model as one option id ("<sourceId|builtin>::<model>", model-chain.ts); null = the workspace default. Wins
   * over model / modelSourceId when given. */
  modelOption?: string | null;
  /** This bot's own backup model, an option id; null = only the workspace's backups. */
  backupModel?: string | null;
  scopes?: Record<string, "read" | "read_write">;
  approvalEffects?: string[];
  sendCapPerDay?: number;
  maxMinutes?: number;
  maxToolCalls?: number;
  enabled?: boolean;
  /** ask | auto | never; null = the workspace's approval mode. */
  approvalMode?: string | null;
  /** Second opinion on this bot's replies: a model option id of the "bots" use; null = the workspace's checker. */
  checkerModel?: string | null;
  /** Sharing (sharing.ts): who may use it, one conversation each or one for all, thinking level, description for bots. */
  access?: unknown;
  conversations?: unknown;
  thinking?: unknown;
  profile?: unknown;
  /** Teams (team.ts): department, role in words, the bot it reports to, and whether it hands work to others. */
  department?: string | null;
  teamRole?: string | null;
  leadBotId?: string | null;
  coordinator?: boolean;
  /** web.search and web.read (web-tool.ts): on unless switched off. */
  webSearch?: boolean;
}

/** "Finance", "Sales ops": letters, digits, spaces, & . _ - (1-40); empty = no department. */
const DEPARTMENT = /^[\p{L}\p{N}][\p{L}\p{N} &._-]{0,39}$/u;

export function normaliseTeamFields(input: BotInput): {
  department: string | null;
  teamRole: string;
  leadBotId: string | null;
  coordinator: boolean;
} {
  const department = (input.department ?? "").trim() || null;
  if (department && !DEPARTMENT.test(department))
    throw new BotInputError("Department: 1-40 letters, digits, spaces, & . _ -");
  const teamRole = (input.teamRole ?? "").trim();
  if (teamRole.length > 60) throw new BotInputError("Role: up to 60 characters");
  const leadBotId = (input.leadBotId ?? "").trim() || null;
  if (leadBotId && !/^[A-Za-z0-9-]{8,64}$/.test(leadBotId)) throw new BotInputError("Unknown lead bot");
  return { department, teamRole, leadBotId, coordinator: input.coordinator === true };
}

const NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,39}$/u;

/** The bot's model from modelOption (an option id) or model / modelSourceId. Whether it is allowed is the API's job. */
function modelFields(input: BotInput): { model: string | null; modelSourceId: string | null } {
  if (input.modelOption === undefined)
    return { model: input.model?.trim() || null, modelSourceId: input.modelSourceId?.trim() || null };
  if (input.modelOption === null || input.modelOption === "") return { model: null, modelSourceId: null };
  const p = typeof input.modelOption === "string" ? parseOptionId(input.modelOption.trim()) : null;
  if (!p) throw new BotInputError("Model: pick one of the listed models");
  return { model: p.model, modelSourceId: p.sourceId };
}

/** Validate and normalise a bot definition. The four always-approve effects are added here too. */
export function normaliseBot(
  input: BotInput,
  appMode?: "saas" | "onprem",
): Omit<BotInput, "name" | "instructions" | keyof Sharing> &
  Sharing & {
    name: string;
    instructions: string;
  } {
  const name = (input.name ?? "").trim();
  if (!NAME.test(name)) throw new BotInputError("Name: 1-40 letters, digits, spaces, . _ -");
  const instructions = (input.instructions ?? "").trim();
  if (!instructions) throw new BotInputError("Give the bot its job in a few sentences");
  if (instructions.length > 8000) throw new BotInputError("Instructions up to 8,000 characters");
  const scopes: Record<string, "read" | "read_write"> = {};
  for (const [k, v] of Object.entries(input.scopes ?? {})) {
    if (!/^[a-z0-9_-]{1,40}$/.test(k)) throw new BotInputError(`Unknown connector name ${k}`);
    if (v !== "read" && v !== "read_write") throw new BotInputError(`Scope for ${k} must be read or read_write`);
    scopes[k] = v;
  }
  for (const e of input.approvalEffects ?? [])
    if (!(EFFECTS as readonly string[]).includes(e)) throw new BotInputError(`Unknown effect ${e}`);
  const approvalMode = input.approvalMode || null;
  if (approvalMode !== null) {
    const why = modeRefusal(approvalMode, appMode ?? "onprem");
    if (why) throw new BotInputError(why);
  }
  let sharing: Sharing;
  try {
    sharing = normaliseSharing(input);
  } catch (e) {
    if (e instanceof BotSharingError) throw new BotInputError(e.message);
    throw e;
  }
  const int = (v: number | undefined, lo: number, hi: number, d: number, what: string) => {
    if (v === undefined || v === null) return d;
    if (!Number.isInteger(v) || v < lo || v > hi) throw new BotInputError(`${what}: ${lo}-${hi}`);
    return v;
  };
  return {
    name,
    instructions,
    ...modelFields(input),
    backupModel: typeof input.backupModel === "string" && input.backupModel.trim() ? input.backupModel.trim() : null,
    scopes,
    approvalEffects: effectiveApprovalEffects(input.approvalEffects ?? []),
    sendCapPerDay: int(input.sendCapPerDay, 0, 500, 20, "Daily send cap"),
    maxMinutes: int(input.maxMinutes, 1, 120, 10, "Time limit (minutes)"),
    maxToolCalls: int(input.maxToolCalls, 1, 500, 40, "Tool-call limit"),
    enabled: input.enabled ?? true,
    approvalMode,
    checkerModel:
      typeof input.checkerModel === "string" && input.checkerModel.trim() ? input.checkerModel.trim() : null,
    ...sharing,
    ...normaliseTeamFields(input),
    webSearch: input.webSearch !== false,
  };
}

export async function getBot(tx: Tx, tenantId: string, botId: string): Promise<Bot | undefined> {
  const [b] = await tx
    .select()
    .from(bots)
    .where(and(eq(bots.tenantId, tenantId), eq(bots.id, botId)));
  return b;
}

export async function enqueueJob(tx: Tx, tenantId: string, kind: "run" | "resume" | "scribe", refId: string) {
  await tx.insert(botJobs).values({ id: crypto.randomUUID(), tenantId, kind, refId });
  await tx.execute(sql`select pg_notify(${JOB_CHANNEL}, ${kind})`);
}

export interface NewRun {
  botId: string;
  trigger: string;
  input: string;
  routineId?: string | null;
  roomId?: string | null;
  createdBy?: string | null;
}

/** Create a queued run and its job. The worker starts it in a sandbox. */
/** Runs a person starts themselves; the same list is in check_bot_run_access (functions.sql). */
export const PERSON_TRIGGERS = ["manual", "mention", "dm", "call", "call_summary", "api", "task"];

export async function createRun(tx: Tx, tenantId: string, r: NewRun): Promise<Run> {
  const bot = await getBot(tx, tenantId, r.botId);
  if (!bot) throw new BotInputError("No such bot");
  if (!bot.enabled) throw new BotInputError(`${bot.name} is switched off`);
  // Sharing: a person may only start a run of a bot they may use (the bot_run_access trigger checks it again).
  if (r.createdBy && PERSON_TRIGGERS.includes(r.trigger) && !(await mayUseBot(tx, tenantId, bot, r.createdBy)))
    throw new BotAccessError(bot.name);
  const [run] = await tx
    .insert(botRuns)
    .values({
      id: crypto.randomUUID(),
      tenantId,
      botId: bot.id,
      trigger: r.trigger,
      input: r.input.slice(0, 20_000),
      routineId: r.routineId ?? null,
      roomId: r.roomId ?? null,
      createdBy: r.createdBy ?? null,
    })
    .returning();
  await enqueueJob(tx, tenantId, "run", run!.id);
  // In a room the reply's place is held at once ("<bot> is thinking…"); the broker streams the text into it and
  // makes it final (or turns it into the error line) when the run ends.
  if (run!.roomId)
    await postRoomMessage(tx, tenantId, {
      roomId: run!.roomId,
      authorType: "bot",
      authorId: bot.id,
      authorName: bot.name,
      body: "",
      runId: run!.id,
      state: "thinking",
    });
  await logActivity(tx, {
    tenantId,
    actorId: r.createdBy ?? null,
    action: "bot.run.queued",
    targetType: "bot_run",
    targetId: run!.id,
    detail: { bot: bot.name, trigger: r.trigger, routineId: r.routineId ?? null, roomId: r.roomId ?? null },
  });
  return run!;
}

export async function postRoomMessage(
  tx: Tx,
  tenantId: string,
  m: {
    roomId: string;
    authorType: "user" | "bot" | "system";
    authorId?: string | null;
    authorName: string;
    body: string;
    runId?: string | null;
    approvalId?: string | null;
    formId?: string | null;
    state?: "thinking" | "streaming" | null;
    attachments?: RoomMessage["attachments"];
  },
): Promise<RoomMessage> {
  const [row] = await tx
    .insert(roomMessages)
    .values({
      id: crypto.randomUUID(),
      tenantId,
      roomId: m.roomId,
      authorType: m.authorType,
      authorId: m.authorId ?? null,
      authorName: m.authorName,
      body: m.body.slice(0, 20_000),
      runId: m.runId ?? null,
      approvalId: m.approvalId ?? null,
      formId: m.formId ?? null,
      state: m.state ?? null,
      attachments: m.attachments?.length ? m.attachments : null,
    })
    .returning();
  // Wake live streams; the payload holds ids only, listeners re-read under their own tenant.
  await tx.execute(sql`select pg_notify(${ROOM_CHANNEL}, ${JSON.stringify({ t: tenantId, r: m.roomId })})`);
  return row!;
}

const notifyRoom = (tx: Tx, tenantId: string, roomId: string) =>
  tx.execute(sql`select pg_notify(${ROOM_CHANNEL}, ${JSON.stringify({ t: tenantId, r: roomId })})`);

/** A new seq for an updated message, so live clients (which fetch after the last seq they saw) pick the change up. */
const nextSeq = sql`nextval(pg_get_serial_sequence('room_messages', 'seq'))`;

/**
 * Stream into a run's placeholder reply: the text so far and/or what the bot is doing. Only a reply still in
 * progress changes; returns false when the run has none (no room, or already final).
 */
export async function updateRunReply(
  tx: Tx,
  tenantId: string,
  runId: string,
  u: { text?: string; activity?: string | null },
): Promise<boolean> {
  const set: Record<string, unknown> = { seq: nextSeq };
  if (u.text?.trim()) {
    set.body = u.text.slice(0, 20_000);
    set.state = "streaming";
  }
  if (u.activity !== undefined) set.activity = u.activity?.slice(0, 200) ?? null;
  const [row] = await tx
    .update(roomMessages)
    .set(set)
    .where(
      and(eq(roomMessages.tenantId, tenantId), eq(roomMessages.runId, runId), sql`${roomMessages.state} is not null`),
    )
    .returning({ roomId: roomMessages.roomId });
  if (row) await notifyRoom(tx, tenantId, row.roomId);
  return !!row;
}

/**
 * A run's final word in its room: replaces the placeholder reply (keeping its place) or, if there is none (a resumed
 * run), posts a new message.
 */
/** The checker model's review of a bot's reply: saved on the message and pushed to the room as an update. */
export async function setRoomMessageCheck(
  tx: Tx,
  tenantId: string,
  messageId: string,
  check: { model: string; status: "ok" | "issues" | "failed"; issues: string[] },
): Promise<void> {
  const [row] = await tx
    .update(roomMessages)
    .set({ check, seq: nextSeq })
    .where(and(eq(roomMessages.tenantId, tenantId), eq(roomMessages.id, messageId)))
    .returning({ roomId: roomMessages.roomId });
  if (row) await notifyRoom(tx, tenantId, row.roomId);
}

export async function finishRunReply(
  tx: Tx,
  tenantId: string,
  run: { id: string; roomId: string | null },
  m: { authorType: "bot" | "system"; authorId?: string | null; authorName: string; body: string },
): Promise<RoomMessage | null> {
  if (!run.roomId) return null;
  let body = m.body;
  // The follow-up after a voice call starts with "Title: ..." (the call card's title); that line is not shown.
  if (m.authorType === "bot") {
    const t = /^\s*Title:\s*(.{1,200})\n+/.exec(body);
    if (t) {
      const named = await tx
        .update(botCalls)
        .set({ title: t[1]!.trim().slice(0, 120) })
        .where(and(eq(botCalls.tenantId, tenantId), eq(botCalls.followupRunId, run.id)))
        .returning({ id: botCalls.id });
      if (named.length) body = body.slice(t[0].length);
    }
  }
  const [row] = await tx
    .update(roomMessages)
    .set({
      seq: nextSeq,
      authorType: m.authorType,
      authorName: m.authorName,
      body: body.slice(0, 20_000),
      state: null,
      activity: null,
    })
    .where(
      and(eq(roomMessages.tenantId, tenantId), eq(roomMessages.runId, run.id), sql`${roomMessages.state} is not null`),
    )
    .returning();
  if (row) {
    await notifyRoom(tx, tenantId, run.roomId);
    return row;
  }
  return postRoomMessage(tx, tenantId, { roomId: run.roomId, runId: run.id, ...m, body });
}

/**
 * A run's reply so far is made final where it stands, then an event line follows it ("Asked @Computer helper"), so
 * what comes next in the conversation (the other bot's answer) shows under both. A placeholder with no text yet
 * becomes the event line itself (live clients update it in place; nothing is left "thinking").
 */
export async function settleRunReply(
  tx: Tx,
  tenantId: string,
  run: { id: string; roomId: string | null },
  line: { authorName: string; body: string; attachments?: RoomMessage["attachments"] },
): Promise<void> {
  if (!run.roomId) return;
  const open = and(
    eq(roomMessages.tenantId, tenantId),
    eq(roomMessages.runId, run.id),
    sql`${roomMessages.state} is not null`,
  );
  const [empty] = await tx
    .update(roomMessages)
    .set({
      seq: nextSeq,
      state: null,
      activity: null,
      authorType: "system",
      authorName: line.authorName,
      body: line.body,
      attachments: line.attachments ?? null,
    })
    .where(and(open, sql`btrim(${roomMessages.body}) = ''`))
    .returning({ id: roomMessages.id });
  if (empty) {
    await notifyRoom(tx, tenantId, run.roomId);
    return;
  }
  await tx.update(roomMessages).set({ seq: nextSeq, state: null, activity: null }).where(open);
  await postRoomMessage(tx, tenantId, {
    roomId: run.roomId,
    authorType: "system",
    authorName: line.authorName,
    body: line.body,
    runId: run.id,
    attachments: line.attachments ?? null,
  });
}

/** Attachments added to a message already posted (a reply's link chips, an event line's bot chip). */
export async function addMessageAttachments(
  tx: Tx,
  tenantId: string,
  messageId: string,
  add: NonNullable<RoomMessage["attachments"]>,
) {
  if (!add.length) return;
  const [row] = await tx
    .select({ roomId: roomMessages.roomId, attachments: roomMessages.attachments })
    .from(roomMessages)
    .where(and(eq(roomMessages.tenantId, tenantId), eq(roomMessages.id, messageId)));
  if (!row) return;
  await tx
    .update(roomMessages)
    .set({ attachments: [...(row.attachments ?? []), ...add], seq: nextSeq })
    .where(and(eq(roomMessages.tenantId, tenantId), eq(roomMessages.id, messageId)));
  await notifyRoom(tx, tenantId, row.roomId);
}

/**
 * Who may delete a chat-room message: owners and admins any message (people's, bots', system notes); a member only
 * their own.
 */
export function canDeleteRoomMessage(
  m: Pick<RoomMessage, "authorType" | "authorId">,
  user: { id: string; admin: boolean },
): boolean {
  if (user.admin) return true;
  return m.authorType === "user" && m.authorId === user.id;
}

export class RoomMessageForbiddenError extends Error {}

/**
 * Delete one message from a room (tenant-scoped, RLS is the backstop), log it without its text, and wake the room's
 * live streams so everyone's view drops it. Returns null when there is no such message in this room.
 */
export async function deleteRoomMessage(
  tx: Tx,
  tenantId: string,
  roomId: string,
  messageId: string,
  user: { id: string; email: string; admin: boolean },
): Promise<RoomMessage | null> {
  const [m] = await tx
    .select()
    .from(roomMessages)
    .where(and(eq(roomMessages.tenantId, tenantId), eq(roomMessages.roomId, roomId), eq(roomMessages.id, messageId)));
  if (!m) return null;
  if (!canDeleteRoomMessage(m, user)) throw new RoomMessageForbiddenError("You can delete only your own messages");
  await tx.delete(roomMessages).where(and(eq(roomMessages.tenantId, tenantId), eq(roomMessages.id, messageId)));
  await logActivity(tx, {
    tenantId,
    actorId: user.id,
    actorEmail: user.email,
    action: "room.message.delete",
    targetType: "room_message",
    targetId: messageId,
    detail: { roomId, authorType: m.authorType, author: m.authorName, own: m.authorId === user.id },
  });
  await tx.execute(sql`select pg_notify(${ROOM_CHANNEL}, ${JSON.stringify({ t: tenantId, r: roomId })})`);
  return m;
}

/** The room people land on first; every bot of the tenant is in it. */
export async function ensureGeneralRoom(tx: Tx, tenantId: string, userId: string): Promise<Room> {
  const [existing] = await tx
    .select()
    .from(rooms)
    .where(and(eq(rooms.tenantId, tenantId), eq(rooms.slug, "general")));
  if (existing) return existing;
  const [r] = await tx
    .insert(rooms)
    .values({ id: crypto.randomUUID(), tenantId, slug: "general", title: "general", createdBy: userId })
    .onConflictDoNothing()
    .returning();
  if (r) return r;
  const [again] = await tx
    .select()
    .from(rooms)
    .where(and(eq(rooms.tenantId, tenantId), eq(rooms.slug, "general")));
  return again!;
}

/** Bots that answer in this room: its listed bots, or every enabled bot for an open room with none listed. */
export async function roomBots(tx: Tx, tenantId: string, room: Room): Promise<Bot[]> {
  const all = await tx
    .select()
    .from(bots)
    .where(and(eq(bots.tenantId, tenantId), eq(bots.enabled, true)));
  return room.botIds.length ? all.filter((b) => room.botIds.includes(b.id)) : all;
}

/**
 * The bots a room message goes to: the @mentioned ones; in a room with exactly one bot, that bot answers every
 * message (nobody guesses they must @mention it). With several bots and no mention, nobody; the sender gets a hint.
 */
export function addressedBots<T extends TeamBotLike>(body: string, inRoom: T[]): T[] {
  const hit = mentionedBots(body, inRoom);
  // "@Finance": the Finance department's lead (when no bot has that name).
  for (const lead of mentionedDepartmentLeads(body, inRoom)) if (!hit.includes(lead)) hit.push(lead);
  if (hit.length) return hit;
  return inRoom.length === 1 ? [inRoom[0]!] : [];
}

export interface TeamBotLike {
  name: string;
  id?: string;
  department?: string | null;
  leadBotId?: string | null;
  coordinator?: boolean;
}

/**
 * A department's lead: among its bots, the one who reports to nobody in the department (a coordinator first, then
 * by name). Undefined when no bot is in that department.
 */
export function departmentLead<T extends TeamBotLike>(department: string, all: T[]): T | undefined {
  const d = department.toLowerCase();
  const members = all.filter((b) => b.department?.toLowerCase() === d);
  const ids = new Set(members.map((b) => b.id));
  const tops = members
    .filter((b) => !b.leadBotId || !ids.has(b.leadBotId))
    .sort((a, b) => Number(b.coordinator ?? false) - Number(a.coordinator ?? false) || a.name.localeCompare(b.name));
  return tops[0] ?? members.find((b) => b.coordinator) ?? members[0];
}

/** "@Finance can you…" -> the Finance lead, for every department named after an @ that is not also a bot's name. */
export function mentionedDepartmentLeads<T extends TeamBotLike>(body: string, all: T[]): T[] {
  const lower = body.toLowerCase();
  const names = new Set(all.map((b) => b.name.toLowerCase()));
  const departments = [...new Set(all.map((b) => b.department).filter((d): d is string => !!d))];
  const out: T[] = [];
  for (const d of departments.sort((a, b) => b.length - a.length)) {
    if (names.has(d.toLowerCase())) continue;
    const needle = `@${d.toLowerCase()}`;
    const i = lower.indexOf(needle);
    if (i < 0) continue;
    const after = lower[i + needle.length];
    if (after !== undefined && /[\p{L}\p{N}]/u.test(after)) continue;
    const lead = departmentLead(d, all);
    if (lead && !out.includes(lead)) out.push(lead);
  }
  return out;
}

/** What the sender sees under a message no bot will answer. */
export function noMentionHint(inRoom: TeamBotLike[]): string | null {
  if (inRoom.length < 2) return null;
  const departments = [...new Set(inRoom.map((b) => b.department).filter((d): d is string => !!d))].sort();
  return `No bot was mentioned. Type @ to pick one: ${inRoom.map((b) => `@${b.name}`).join(", ")}${
    departments.length ? ` (or a department's lead: ${departments.map((d) => `@${d}`).join(", ")})` : ""
  }`;
}

/** "@Deadline Watch do x" -> bots whose name follows an @, longest names first. */
export function mentionedBots<T extends { name: string }>(body: string, candidates: T[]): T[] {
  const lower = body.toLowerCase();
  const sorted = [...candidates].sort((a, b) => b.name.length - a.name.length);
  const hit: T[] = [];
  for (const b of sorted) {
    const needle = `@${b.name.toLowerCase()}`;
    const i = lower.indexOf(needle);
    if (i < 0) continue;
    const after = lower[i + needle.length];
    if (after !== undefined && /[\p{L}\p{N}]/u.test(after)) continue;
    hit.push(b);
  }
  return hit;
}

/**
 * Who sees a room. A shared room: its members (everyone when none are listed), its maker and admins. A direct
 * conversation with a bot: only its person, and owners/admins only when the workspace lets them (adminsReadDms).
 */
export function canSeeRoom(
  room: Pick<Room, "memberIds" | "createdBy"> & Partial<Pick<Room, "kind" | "dmUserId">>,
  userId: string,
  admin: boolean,
  opts: { adminsReadDms?: boolean; mayUseBot?: boolean } = {},
): boolean {
  // A bot's shared conversation (no person): everyone who may use the bot.
  if (room.kind === "dm" && !room.dmUserId) return admin || opts.mayUseBot === true;
  if (room.kind === "dm") return room.dmUserId === userId || (admin && opts.adminsReadDms === true);
  return admin || room.memberIds.length === 0 || room.memberIds.includes(userId) || room.createdBy === userId;
}

/** The slug of one person's direct conversation with one bot (unique per tenant, never shown as a room). */
export const dmSlug = (botId: string, userId: string) => `dm-${botId}-${userId}`.slice(0, 200);

/** The slug of a bot's shared conversation (bots.conversations = "shared"): one for everyone who may use the bot. */
export const sharedDmSlug = (botId: string) => `dm-${botId}-shared`.slice(0, 200);

/** A bot's shared conversation, made on first open: a dm with no person. Who sees it follows the bot's access. */
export async function ensureSharedDmRoom(
  tx: Tx,
  tenantId: string,
  bot: Pick<Bot, "id" | "name">,
  userId: string,
): Promise<{ room: Room; created: boolean }> {
  const slug = sharedDmSlug(bot.id);
  const find = () =>
    tx
      .select()
      .from(rooms)
      .where(and(eq(rooms.tenantId, tenantId), eq(rooms.slug, slug)));
  const [existing] = await find();
  if (existing) return { room: existing, created: false };
  const [r] = await tx
    .insert(rooms)
    .values({
      id: crypto.randomUUID(),
      tenantId,
      slug,
      title: bot.name,
      kind: "dm",
      dmUserId: null,
      dmBotId: bot.id,
      memberIds: [],
      botIds: [bot.id],
      createdBy: userId,
    })
    .onConflictDoNothing()
    .returning();
  if (r) return { room: r, created: true };
  const [again] = await find();
  return { room: again!, created: false };
}

/** The conversation a person has with a bot: the shared one when the bot is set to shared, else their own. */
export const ensureConversation = (
  tx: Tx,
  tenantId: string,
  bot: Pick<Bot, "id" | "name" | "conversations">,
  userId: string,
) =>
  bot.conversations === "shared"
    ? ensureSharedDmRoom(tx, tenantId, bot, userId)
    : ensureDmRoom(tx, tenantId, bot, userId);

/** One person's direct conversation with a bot, made on first open. Only that person is a member. */
export async function ensureDmRoom(
  tx: Tx,
  tenantId: string,
  bot: Pick<Bot, "id" | "name">,
  userId: string,
): Promise<{ room: Room; created: boolean }> {
  const slug = dmSlug(bot.id, userId);
  const find = () =>
    tx
      .select()
      .from(rooms)
      .where(and(eq(rooms.tenantId, tenantId), eq(rooms.slug, slug)));
  const [existing] = await find();
  if (existing) return { room: existing, created: false };
  const [r] = await tx
    .insert(rooms)
    .values({
      id: crypto.randomUUID(),
      tenantId,
      slug,
      title: bot.name,
      kind: "dm",
      dmUserId: userId,
      dmBotId: bot.id,
      memberIds: [userId],
      botIds: [bot.id],
      createdBy: userId,
    })
    .onConflictDoNothing()
    .returning();
  if (r) return { room: r, created: true };
  const [again] = await find();
  return { room: again!, created: false };
}

/**
 * Next due time for a scheduled routine, honouring the night queue. A one-off routine (run_at, no cron) is due at
 * run_at until that instant has passed, then never again: the worker computes this right after it fires, so the
 * routine is left with no next run and shows as Finished.
 */
export function nextRoutineTime(
  r: Pick<Routine, "trigger" | "cron" | "nightOnly" | "enabled"> & {
    timezone?: string | null;
    runAt?: Date | null;
  },
  from = new Date(),
) {
  if (!r.enabled || r.trigger !== "schedule") return null;
  if (!r.cron) return r.runAt && r.runAt.getTime() > from.getTime() ? r.runAt : null;
  const tz = r.timezone || "UTC";
  const t = nextCronTime(r.cron, from, tz);
  return r.nightOnly && !isNight(t, tz) ? nextNightStart(t, tz) : t;
}

export type ApprovalDecision = "approve" | "reject";

/**
 * A person approves or rejects a paused action. The worker carries it out (approve) or tells the bot
 * (reject) and resumes the run. Only pending approvals can be decided; deciding twice is refused.
 */
export async function decideApproval(
  tx: Tx,
  tenantId: string,
  approvalId: string,
  decision: ApprovalDecision,
  user: { id: string; email: string },
  /** A draft card's fields as the person edited them (drafts.ts); only with "approve" (Send). */
  edits?: Record<string, unknown> | null,
) {
  let editedArgs: Record<string, unknown> | null = null;
  let changed: string[] = [];
  if (edits && Object.keys(edits).length) {
    if (decision !== "approve") throw new DraftEditError("Edits are sent with Send, not with Discard");
    const [cur] = await tx
      .select({ tool: botApprovals.tool, effect: botApprovals.effect, args: botApprovals.args })
      .from(botApprovals)
      .where(and(eq(botApprovals.tenantId, tenantId), eq(botApprovals.id, approvalId)));
    if (!cur) return null;
    const r = applyDraftEdits(cur.tool, cur.effect, cur.args, edits);
    if (r.changed.length) {
      editedArgs = r.args;
      changed = r.changed;
    }
  }
  const [a] = await tx
    .update(botApprovals)
    .set({
      status: decision === "approve" ? "approved" : "rejected",
      decidedBy: user.id,
      decidedAt: new Date(),
      editedArgs,
    })
    .where(
      and(eq(botApprovals.tenantId, tenantId), eq(botApprovals.id, approvalId), eq(botApprovals.status, "pending")),
    )
    .returning();
  if (!a) return null;
  await logActivity(tx, {
    tenantId,
    actorId: user.id,
    actorEmail: user.email,
    action: decision === "approve" ? "bot.approval.approve" : "bot.approval.reject",
    targetType: "bot_approval",
    targetId: a.id,
    detail: { tool: a.tool, effect: a.effect, runId: a.runId, ...(changed.length ? { edited: changed } : {}) },
  });
  if (a.roomId) {
    const draft = draftOf(a.tool, a.effect, a.args);
    const verb =
      decision === "approve"
        ? draft
          ? changed.length
            ? `edited and sent the ${draft.title.toLowerCase()} (${changed.join(", ")})`
            : `sent the ${draft.title.toLowerCase()}`
          : `approved ${a.tool}`
        : draft
          ? `discarded the ${draft.title.toLowerCase()}`
          : `rejected ${a.tool}`;
    await postRoomMessage(tx, tenantId, {
      roomId: a.roomId,
      authorType: "system",
      authorName: "Approvals",
      body: `${user.email} ${verb}.`,
      runId: a.runId,
      approvalId: a.id,
    });
  }
  if (decision === "approve") await maybeSuggestRule(tx, tenantId, a);
  await enqueueJob(tx, tenantId, "resume", a.runId);
  return a;
}

/**
 * After people approved the same kind of action for a bot several times in 30 days (same tool, and the same channel,
 * recipient domain or site), the bot suggests a Never-ask rule. Only an admin can accept it (Settings › Approvals);
 * a suggestion is made once, accepted or dismissed.
 */
export async function maybeSuggestRule(
  tx: Tx,
  tenantId: string,
  a: Pick<typeof botApprovals.$inferSelect, "botId" | "tool" | "args" | "roomId" | "runId">,
): Promise<string | null> {
  if (safetyCheck({ name: a.tool, effect: "send" }, a.args)) return null;
  const { key, conditions } = suggestionKey({ name: a.tool }, a.args);
  const recent = await tx
    .select({ args: botApprovals.args })
    .from(botApprovals)
    .where(
      and(
        eq(botApprovals.tenantId, tenantId),
        eq(botApprovals.botId, a.botId),
        eq(botApprovals.tool, a.tool),
        eq(botApprovals.status, "approved"),
        sql`${botApprovals.decidedAt} > now() - interval '30 days'`,
      ),
    )
    .orderBy(desc(botApprovals.createdAt))
    .limit(50);
  const n = recent.filter((r) => suggestionKey({ name: a.tool }, r.args).key === key).length;
  if (n < SUGGEST_AFTER) return null;
  const existing = await tx
    .select({ conditions: approvalRules.conditions, botId: approvalRules.botId })
    .from(approvalRules)
    .where(and(eq(approvalRules.tenantId, tenantId), eq(approvalRules.tool, a.tool)));
  const same = JSON.stringify(conditions);
  if (existing.some((r) => (r.botId === null || r.botId === a.botId) && JSON.stringify(r.conditions) === same))
    return null;
  const id = crypto.randomUUID();
  await tx.insert(approvalRules).values({
    id,
    tenantId,
    botId: a.botId,
    kind: "never",
    tool: a.tool,
    conditions: conditions as Record<string, unknown>,
    status: "suggested",
    suggestedByBotId: a.botId,
    evidence: n,
  });
  const [bot] = await tx
    .select({ name: bots.name })
    .from(bots)
    .where(and(eq(bots.tenantId, tenantId), eq(bots.id, a.botId)));
  const sentence = ruleSentence({ text: null, tool: a.tool, conditions });
  await logActivity(tx, {
    tenantId,
    actorEmail: `bot:${bot?.name ?? "bot"}`,
    action: "approval.rule.suggest",
    targetType: "approval_rule",
    targetId: id,
    detail: { tool: a.tool, conditions, evidence: n },
  });
  if (a.roomId) {
    await postRoomMessage(tx, tenantId, {
      roomId: a.roomId,
      authorType: "bot",
      authorId: a.botId,
      authorName: bot?.name ?? "Bot",
      body: `People approved this ${n} times. Always allow it without asking? (${sentence}) An admin can accept this in Settings › Approvals.`,
      runId: a.runId,
    });
  }
  return id;
}

export async function pendingApprovals(tx: Tx, tenantId: string) {
  return tx
    .select({
      id: botApprovals.id,
      runId: botApprovals.runId,
      botId: botApprovals.botId,
      botName: bots.name,
      botAvatar: bots.avatar,
      tool: botApprovals.tool,
      effect: botApprovals.effect,
      args: botApprovals.args,
      summary: botApprovals.summary,
      reviewReason: botApprovals.reviewReason,
      status: botApprovals.status,
      roomId: botApprovals.roomId,
      expiresAt: botApprovals.expiresAt,
      createdAt: botApprovals.createdAt,
    })
    .from(botApprovals)
    .innerJoin(bots, and(eq(bots.tenantId, botApprovals.tenantId), eq(bots.id, botApprovals.botId)))
    .where(and(eq(botApprovals.tenantId, tenantId), eq(botApprovals.status, "pending")))
    .orderBy(desc(botApprovals.createdAt));
}

export async function stopRun(tx: Tx, tenantId: string, runId: string, userId: string) {
  const [r] = await tx
    .update(botRuns)
    .set({ status: "stopped", finishedAt: new Date(), tokenHash: null })
    .where(
      and(
        eq(botRuns.tenantId, tenantId),
        eq(botRuns.id, runId),
        inArray(botRuns.status, ["queued", "running", "waiting_approval"]),
      ),
    )
    .returning();
  if (r) {
    await tx
      .update(botApprovals)
      .set({ status: "rejected", decidedBy: userId, decidedAt: new Date(), result: "run stopped" })
      .where(
        and(eq(botApprovals.tenantId, tenantId), eq(botApprovals.runId, runId), eq(botApprovals.status, "pending")),
      );
    if (r.roomId) {
      const bot = await getBot(tx, tenantId, r.botId);
      await finishRunReply(tx, tenantId, r, {
        authorType: "system",
        authorId: r.botId,
        authorName: bot?.name ?? "Bots",
        body: `${bot?.name ?? "The bot"} was stopped by a person.`,
      });
    }
    await logActivity(tx, {
      tenantId,
      actorId: userId,
      action: "bot.run.stop",
      targetType: "bot_run",
      targetId: runId,
    });
    // Bots working together (team.ts): the work it handed out stops too, and its coordinator learns it ended.
    for (const child of await activeChildRuns(tx, tenantId, runId)) await stopRun(tx, tenantId, child, userId);
    await teamRunEnded(tx, tenantId, runId);
  }
  return r ?? null;
}
