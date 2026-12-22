/**
 * The task board: one set of rules for the Tasks page (apps/web/lib/server/tasks.ts) and for bots' tasks.* tools.
 *
 * - A card has a title, notes, a column (To do / Doing / Waiting on a person / Done), an owner (a member or a bot),
 *   a due day and links to places in the app or on the web. Every member of the workspace sees the board.
 * - A card given to a bot is worked: a run is started with the card as the instruction (startTaskRun) and the card
 *   moves to Doing. The bot moves it itself with tasks.update; a run that ends, or stops to wait for an approval,
 *   without the bot having moved the card moves it (settleTaskRuns: done -> Done, failed or stopped or waiting for an
 *   approval -> Waiting on a person).
 * - Bots: the tenant, the bot and the run always come from the run (GatewayCallContext), never from the model's
 *   arguments. tasks.list is "read"; tasks.create and tasks.update are "write", so a bot whose writes wait for a
 *   person asks first. A bot may give a card to itself, to a person or to another bot of the workspace (by name).
 *   A card a bot gives to itself is not started as a second run (it is already running). A card a bot gives to
 *   another bot is not started either: only a person starts a bot's work (createTask and updateTask start a run
 *   only for a person), so bots cannot set each other running in a loop; the person presses "Have the bot do it".
 * - Every change is in the activity log (task.create, task.update, task.delete, task.run) with the card's id and
 *   what changed, not its notes.
 */
import {
  botRuns,
  bots,
  currentSpaceScope,
  type Db,
  logActivity,
  member,
  spaceMembers,
  type Tx,
  tasks,
  user,
  withTenant,
} from "@inferazo/db";
import { and, asc, desc, eq, inArray, isNotNull, max, ne } from "drizzle-orm";
import type { GatewayCallContext, GatewayResult, McpGateway } from "./gateway";
import { createRun } from "./service";
import {
  appendNote,
  cleanEmail,
  cleanTaskFields,
  filterTasks,
  isStatus,
  MAX_DONE_TASKS,
  MAX_OPEN_TASKS,
  settleTask,
  TASK_STATUS_LABEL,
  TASK_STATUSES,
  type TaskFields,
  TaskInputError,
  type TaskStatus,
  taskInstruction,
} from "./task-rules";
import type { ToolDef } from "./types";

export * from "./task-rules";

export type Task = typeof tasks.$inferSelect;

/** Who is changing the board: a member, or a bot inside a run. */
export interface TaskActor {
  kind: "person" | "bot";
  /** The user id or the bot id. */
  id: string;
  label: string;
  /** A bot's run. */
  runId?: string;
}

export interface TaskOwner {
  ownerType: "person" | "bot" | null;
  ownerId: string | null;
  ownerLabel: string | null;
}
const NOBODY: TaskOwner = { ownerType: null, ownerId: null, ownerLabel: null };

/** The people who can own a card: the workspace's members. */
export async function taskPeople(tx: Tx, tenantId: string, spaceId = currentSpaceScope()?.spaceId ?? null) {
  const people = await tx
    .select({ id: user.id, name: user.name, email: user.email })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(eq(member.organizationId, tenantId))
    .orderBy(asc(user.name));
  // In a space (Spaces), a card is given only to that space's members.
  if (!spaceId) return people;
  const inSpace = new Set(
    (
      await tx
        .select({ userId: spaceMembers.userId })
        .from(spaceMembers)
        .where(and(eq(spaceMembers.tenantId, tenantId), eq(spaceMembers.spaceId, spaceId)))
    ).map((m) => m.userId),
  );
  return people.filter((p) => inSpace.has(p.id));
}

/** An owner from a request ({ type, id }), checked against this workspace; null or no type = nobody. */
export async function resolveOwner(tx: Tx, tenantId: string, raw: unknown): Promise<TaskOwner> {
  const o = (raw ?? null) as { type?: unknown; id?: unknown } | null;
  if (!o?.type) return NOBODY;
  const id = String(o.id ?? "");
  if (o.type === "bot") {
    const [b] = await tx
      .select({ id: bots.id, name: bots.name })
      .from(bots)
      .where(and(eq(bots.tenantId, tenantId), eq(bots.id, id)));
    if (!b) throw new TaskInputError("No such bot");
    return { ownerType: "bot", ownerId: b.id, ownerLabel: b.name };
  }
  if (o.type === "person") {
    const p = (await taskPeople(tx, tenantId)).find((x) => x.id === id);
    if (!p) throw new TaskInputError("That person is not in this workspace");
    return { ownerType: "person", ownerId: p.id, ownerLabel: p.name || p.email };
  }
  throw new TaskInputError("The owner is a person or a bot");
}

async function endOfColumn(tx: Tx, tenantId: string, status: string): Promise<number> {
  const [r] = await tx
    .select({ p: max(tasks.position) })
    .from(tasks)
    .where(and(eq(tasks.tenantId, tenantId), eq(tasks.status, status)));
  return (r?.p ?? -1) + 1;
}

const actorId = (a: TaskActor) => (a.kind === "bot" ? `bot:${a.id}` : a.id);

async function logTask(tx: Tx, tenantId: string, a: TaskActor, action: string, t: Task, detail: object = {}) {
  await logActivity(tx, {
    tenantId,
    actorId: a.kind === "person" ? a.id : null,
    actorEmail: a.kind === "person" ? a.label : `bot:${a.id}`,
    action,
    targetType: "task",
    targetId: t.id,
    detail: { title: t.title, ...(a.kind === "bot" ? { by: "bot", runId: a.runId ?? null } : {}), ...detail },
  });
}

/**
 * Start a run for a card owned by a bot and move the card to Doing. `startedBy` is the person who handed it over
 * (null for a bot). Throws BotInputError (the bot is switched off) like any other run.
 */
export async function startTaskRun(tx: Tx, tenantId: string, t: Task, a: TaskActor): Promise<Task> {
  if (t.ownerType !== "bot" || !t.ownerId) throw new TaskInputError("Give the task to a bot first");
  const run = await createRun(tx, tenantId, {
    botId: t.ownerId,
    trigger: "task",
    input: taskInstruction(t),
    createdBy: a.kind === "person" ? a.id : null,
  });
  const [row] = await tx
    .update(tasks)
    .set({
      runId: run.id,
      runSeen: run.status,
      status: "doing",
      position: t.status === "doing" ? t.position : await endOfColumn(tx, tenantId, "doing"),
      doneAt: null,
      updatedAt: new Date(),
    })
    .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, t.id)))
    .returning();
  await logTask(tx, tenantId, a, "task.run", row!, { bot: t.ownerLabel, taskRunId: run.id });
  return row!;
}

export interface NewTask extends TaskFields {
  owner?: TaskOwner;
}

/** A new card at the end of its column. A person's card for a bot, still in To do, is started at once. */
export async function createTask(tx: Tx, tenantId: string, a: TaskActor, input: NewTask): Promise<Task> {
  if (!input.title) throw new TaskInputError("Give the task a title");
  const status = input.status ?? "todo";
  const owner = input.owner ?? NOBODY;
  const [row] = await tx
    .insert(tasks)
    .values({
      id: crypto.randomUUID(),
      tenantId,
      title: input.title,
      notes: input.notes ?? "",
      status,
      position: await endOfColumn(tx, tenantId, status),
      ...owner,
      dueOn: input.dueOn ?? null,
      links: input.links ?? [],
      contactEmail: input.contactEmail ?? null,
      runId: a.kind === "bot" && owner.ownerType === "bot" && owner.ownerId === a.id ? (a.runId ?? null) : null,
      runSeen: a.kind === "bot" ? "moved" : null,
      createdBy: actorId(a),
      createdByLabel: a.label,
      doneAt: status === "done" ? new Date() : null,
    })
    .returning();
  await logTask(tx, tenantId, a, "task.create", row!, { status, owner: owner.ownerLabel, due: row!.dueOn });
  if (a.kind === "person" && owner.ownerType === "bot" && status === "todo") return startTaskRun(tx, tenantId, row!, a);
  return row!;
}

export interface TaskPatch extends TaskFields {
  owner?: TaskOwner;
  /** Where in its column the card goes (0 = top). Without it a card that changes column goes to the end. */
  index?: number;
}

/** Put `id` at `index` in a column and number the column 0..n again. */
async function placeInColumn(tx: Tx, tenantId: string, status: string, id: string, index: number) {
  const col = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.tenantId, tenantId), eq(tasks.status, status), ne(tasks.id, id)))
    .orderBy(asc(tasks.position), asc(tasks.createdAt));
  const ids = col.map((c) => c.id);
  ids.splice(Math.max(0, Math.min(index, ids.length)), 0, id);
  for (const [i, tid] of ids.entries())
    await tx
      .update(tasks)
      .set({ position: i })
      .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, tid)));
}

/**
 * Change a card. Returns null when there is no such card in this workspace. A person who gives a card that is still
 * in To do to a bot starts the bot on it.
 */
export async function updateTask(
  tx: Tx,
  tenantId: string,
  a: TaskActor,
  id: string,
  patch: TaskPatch,
): Promise<Task | null> {
  const [before] = await tx
    .select()
    .from(tasks)
    .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, id)));
  if (!before) return null;
  const { owner, index, ...fields } = patch;
  const set: Partial<typeof tasks.$inferInsert> = { ...fields, ...(owner ?? {}) };
  const status = fields.status ?? before.status;
  const moved = status !== before.status;
  if (moved) {
    set.doneAt = status === "done" ? new Date() : null;
    if (index === undefined) set.position = await endOfColumn(tx, tenantId, status);
    // A person or the bot put the card somewhere: a run ending later leaves it there. (A bot that says "doing" has
    // only said it started; that card still follows its run.)
    if (!(a.kind === "bot" && status === "doing")) set.runSeen = "moved";
  }
  const changed = [
    ...Object.keys(fields).filter(
      (k) =>
        JSON.stringify((before as Record<string, unknown>)[k]) !== JSON.stringify((set as Record<string, unknown>)[k]),
    ),
    ...(owner && (owner.ownerType !== before.ownerType || owner.ownerId !== before.ownerId) ? ["owner"] : []),
  ];
  const [row] = await tx
    .update(tasks)
    .set({ ...set, updatedAt: new Date() })
    .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, id)))
    .returning();
  if (index !== undefined) await placeInColumn(tx, tenantId, status, id, index);
  if (changed.length)
    await logTask(tx, tenantId, a, "task.update", row!, {
      changed,
      ...(moved ? { status } : {}),
      ...(changed.includes("owner") ? { owner: row!.ownerLabel } : {}),
    });
  if (a.kind === "person" && changed.includes("owner") && row!.ownerType === "bot" && row!.status === "todo")
    return startTaskRun(tx, tenantId, row!, a);
  return row!;
}

export async function deleteTask(tx: Tx, tenantId: string, a: TaskActor, id: string): Promise<boolean> {
  const [row] = await tx
    .delete(tasks)
    .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, id)))
    .returning();
  if (!row) return false;
  await logTask(tx, tenantId, a, "task.delete", row);
  return true;
}

/** Move the cards whose runs ended (or stopped for an approval) since the board was last read. */
export async function settleTaskRuns(tx: Tx, tenantId: string): Promise<number> {
  const open = await tx
    .select({
      id: tasks.id,
      status: tasks.status,
      runSeen: tasks.runSeen,
      title: tasks.title,
      runStatus: botRuns.status,
      runId: botRuns.id,
    })
    .from(tasks)
    .innerJoin(botRuns, and(eq(botRuns.tenantId, tasks.tenantId), eq(botRuns.id, tasks.runId)))
    .where(and(eq(tasks.tenantId, tenantId), isNotNull(tasks.runId), inArray(tasks.status, ["doing", "waiting"])));
  let n = 0;
  for (const t of open) {
    const s = settleTask(t, t.runStatus);
    if (!s) continue;
    await tx
      .update(tasks)
      .set({
        runSeen: s.runSeen,
        ...(s.status
          ? {
              status: s.status,
              position: await endOfColumn(tx, tenantId, s.status),
              doneAt: s.status === "done" ? new Date() : null,
              updatedAt: new Date(),
            }
          : {}),
      })
      .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, t.id)));
    if (!s.status) continue;
    n++;
    await logActivity(tx, {
      tenantId,
      actorEmail: "system",
      action: "task.update",
      targetType: "task",
      targetId: t.id,
      detail: { title: t.title, changed: ["status"], status: s.status, by: "run", runId: t.runId, run: t.runStatus },
    });
  }
  return n;
}

/** The board: every open card (column order), then the newest finished ones. */
export async function listTasks(tx: Tx, tenantId: string): Promise<Task[]> {
  await settleTaskRuns(tx, tenantId);
  const open = await tx
    .select()
    .from(tasks)
    .where(and(eq(tasks.tenantId, tenantId), ne(tasks.status, "done")))
    .orderBy(asc(tasks.position), asc(tasks.createdAt))
    .limit(MAX_OPEN_TASKS);
  const done = await tx
    .select()
    .from(tasks)
    .where(and(eq(tasks.tenantId, tenantId), eq(tasks.status, "done")))
    .orderBy(desc(tasks.doneAt))
    .limit(MAX_DONE_TASKS);
  return [...open, ...done];
}

// ---------------------------------------------------------------------------------------------------------------
// Bots' tools
// ---------------------------------------------------------------------------------------------------------------

export const TASKS_CONNECTOR = "tasks";
export const TASKS_LABEL = "Task board";

const statusProp = {
  type: "string",
  enum: [...TASK_STATUSES],
  description: "todo, doing, waiting (waiting on a person) or done",
};
const ownerProp = {
  type: "string",
  description:
    'Who it is for: "me" (you), a member\'s email address, another bot\'s name, or "nobody". A card you give to ' +
    "another bot waits on the board until a person starts it.",
};

export const TASKS_TOOLS: ToolDef[] = [
  {
    name: `${TASKS_CONNECTOR}.list`,
    connector: TASKS_CONNECTOR,
    effect: "read",
    description:
      "List the cards on the workspace's task board: id, title, status, owner, due day and the start of the notes. " +
      "Filter with `status`, `mine` (only your own) or `due` (overdue, today, week).",
    inputSchema: {
      type: "object",
      properties: {
        status: statusProp,
        mine: { type: "boolean", description: "Only the tasks given to you" },
        due: { type: "string", enum: ["overdue", "today", "week"] },
      },
      additionalProperties: false,
    },
  },
  {
    name: `${TASKS_CONNECTOR}.create`,
    connector: TASKS_CONNECTOR,
    effect: "write",
    description:
      "Put a new card on the task board, for work that should not be forgotten (a follow-up, something a person " +
      "must do). Give a short title; notes, a due day (YYYY-MM-DD) and an owner are optional.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short, starts with a verb" },
        notes: { type: "string" },
        due: { type: "string", description: "YYYY-MM-DD" },
        owner: ownerProp,
        status: statusProp,
        link: { type: "string", description: "A web address or a page in the app this is about" },
        contact_email: { type: "string", description: "The outside person this is about, if any" },
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: `${TASKS_CONNECTOR}.update`,
    connector: TASKS_CONNECTOR,
    effect: "write",
    description:
      "Change a card by the id tasks.list gave (or the task id you were given): move it (`status`), add a dated " +
      "line to its notes (`note`), or change its title, due day or owner.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        status: statusProp,
        note: { type: "string", description: "One or two sentences added to the notes with your name and the date" },
        title: { type: "string" },
        due: { type: "string", description: 'YYYY-MM-DD, or "" for no due day' },
        owner: ownerProp,
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
];

async function botActor(tx: Tx, ctx: GatewayCallContext): Promise<TaskActor> {
  const [b] = await tx
    .select({ name: bots.name })
    .from(bots)
    .where(and(eq(bots.tenantId, ctx.tenantId), eq(bots.id, ctx.botId)));
  if (!b) throw new Error("bot not found");
  return { kind: "bot", id: ctx.botId, label: b.name, runId: ctx.runId };
}

async function botOwner(tx: Tx, ctx: GatewayCallContext, a: TaskActor, raw: unknown): Promise<TaskOwner | undefined> {
  if (raw === undefined) return undefined;
  const v = String(raw ?? "").trim();
  if (!v || v.toLowerCase() === "nobody") return NOBODY;
  if (v.toLowerCase() === "me") return { ownerType: "bot", ownerId: a.id, ownerLabel: a.label };
  const email = cleanEmail(v);
  if (email) {
    const p = (await taskPeople(tx, ctx.tenantId)).find((x) => x.email.toLowerCase() === email);
    if (p) return { ownerType: "person", ownerId: p.id, ownerLabel: p.name || p.email };
  } else {
    const name = v.replace(/^@/, "").toLowerCase();
    const found = (
      await tx.select({ id: bots.id, name: bots.name }).from(bots).where(eq(bots.tenantId, ctx.tenantId))
    ).filter((b) => b.name.toLowerCase() === name);
    if (found.length === 1) return { ownerType: "bot", ownerId: found[0]!.id, ownerLabel: found[0]!.name };
    if (found.length > 1) throw new TaskInputError(`More than one bot is called ${v}; give the card to a person`);
  }
  throw new TaskInputError(
    'The owner is "me", "nobody", a bot\'s name or the email address of someone in this workspace',
  );
}

const brief = (t: Task) => ({
  id: t.id,
  title: t.title,
  status: t.status,
  owner: t.ownerLabel,
  due: t.dueOn,
  notes: t.notes.length > 300 ? `${t.notes.slice(0, 300)}…` : t.notes,
});

async function toolList(tx: Tx, ctx: GatewayCallContext, args: Record<string, unknown>): Promise<GatewayResult> {
  let list = await listTasks(tx, ctx.tenantId);
  if (args.status !== undefined) {
    if (!isStatus(args.status)) throw new TaskInputError(`The status is one of: ${TASK_STATUSES.join(", ")}`);
    list = list.filter((t) => t.status === args.status);
  }
  list = filterTasks(list, {
    owner: args.mine === true ? `bot:${ctx.botId}` : undefined,
    due: typeof args.due === "string" ? args.due : undefined,
  });
  if (!list.length) return { content: "No tasks match." };
  return { content: JSON.stringify(list.slice(0, 100).map(brief)) };
}

async function toolCreate(tx: Tx, ctx: GatewayCallContext, args: Record<string, unknown>): Promise<GatewayResult> {
  const a = await botActor(tx, ctx);
  const fields = cleanTaskFields({
    title: args.title ?? "",
    notes: args.notes,
    status: args.status,
    due: args.due || undefined,
    links: args.link ? [args.link] : undefined,
    contactEmail: args.contact_email || undefined,
  });
  const owner = await botOwner(tx, ctx, a, args.owner);
  const t = await createTask(tx, ctx.tenantId, a, { ...fields, owner });
  return { content: `Added "${t.title}" to ${TASK_STATUS_LABEL[t.status as TaskStatus]} (task id ${t.id}).` };
}

async function toolUpdate(tx: Tx, ctx: GatewayCallContext, args: Record<string, unknown>): Promise<GatewayResult> {
  const a = await botActor(tx, ctx);
  const id = String(args.id ?? "");
  const [before] = await tx
    .select()
    .from(tasks)
    .where(and(eq(tasks.tenantId, ctx.tenantId), eq(tasks.id, id)));
  if (!before) return { content: "No task has that id.", isError: true };
  const fields = cleanTaskFields({ title: args.title, status: args.status, due: args.due });
  const note = String(args.note ?? "").trim();
  if (note) fields.notes = appendNote(before.notes, a.label, note);
  const owner = await botOwner(tx, ctx, a, args.owner);
  if (!Object.keys(fields).length && !owner) throw new TaskInputError("Say what to change");
  const t = await updateTask(tx, ctx.tenantId, a, id, { ...fields, owner });
  return { content: `"${t!.title}" is in ${TASK_STATUS_LABEL[t!.status as TaskStatus]}.` };
}

/** Adds the tasks tools in front of another gateway. Calls to "tasks.*" never reach it. */
export class TasksGateway implements McpGateway {
  constructor(
    private readonly db: Db,
    private readonly inner: McpGateway,
  ) {}

  async listTools(tenantId: string): Promise<ToolDef[]> {
    const rest = (await this.inner.listTools(tenantId)).filter((t) => t.connector !== TASKS_CONNECTOR);
    return [...TASKS_TOOLS, ...rest];
  }

  async callTool(ctx: GatewayCallContext, name: string, args: Record<string, unknown>): Promise<GatewayResult> {
    if (!name.startsWith(`${TASKS_CONNECTOR}.`)) return this.inner.callTool(ctx, name, args);
    try {
      return await withTenant(this.db, ctx.tenantId, (tx) => {
        if (name === `${TASKS_CONNECTOR}.list`) return toolList(tx, ctx, args);
        if (name === `${TASKS_CONNECTOR}.create`) return toolCreate(tx, ctx, args);
        if (name === `${TASKS_CONNECTOR}.update`) return toolUpdate(tx, ctx, args);
        return Promise.resolve({ content: `Unknown tool ${name}`, isError: true });
      });
    } catch (e) {
      if (e instanceof TaskInputError) return { content: e.message, isError: true };
      return { content: `Could not do that: ${(e as Error).message}`, isError: true };
    }
  }

  async describeCall(ctx: GatewayCallContext, name: string, args: Record<string, unknown>) {
    if (name === `${TASKS_CONNECTOR}.create`) {
      const f = cleanTaskFields({ title: args.title ?? "", due: args.due || undefined });
      return `New task "${f.title}"${f.dueOn ? `, due ${f.dueOn}` : ""}${args.owner ? `, for ${String(args.owner)}` : ""}.`;
    }
    if (name === `${TASKS_CONNECTOR}.update`) {
      const [t] = await withTenant(this.db, ctx.tenantId, (tx) =>
        tx
          .select({ title: tasks.title })
          .from(tasks)
          .where(and(eq(tasks.tenantId, ctx.tenantId), eq(tasks.id, String(args.id ?? "")))),
      );
      if (!t) throw new Error("No task has that id.");
      const f = cleanTaskFields({ status: args.status, due: args.due, title: args.title });
      const parts = [
        f.status ? `move to ${TASK_STATUS_LABEL[f.status]}` : "",
        f.title ? `rename to "${f.title}"` : "",
        f.dueOn !== undefined ? (f.dueOn ? `due ${f.dueOn}` : "no due day") : "",
        args.owner ? `give to ${String(args.owner)}` : "",
        args.note ? `note: ${String(args.note).slice(0, 200)}` : "",
      ].filter(Boolean);
      return `Task "${t.title}": ${parts.join("; ") || "no change"}.`;
    }
    return this.inner.describeCall?.(ctx, name, args) ?? null;
  }
}
