import {
  BotAccessError,
  BotInputError,
  cleanTaskFields,
  createTask,
  deleteTask,
  listTasks,
  mayUseBot,
  resolveOwner,
  startTaskRun,
  type Task,
  type TaskActor,
  TaskInputError,
  taskPeople,
  updateTask,
} from "@inferazo/bots/web";
import { loadConfig } from "@inferazo/core";
import { botRuns, bots, type Tx, tasks, withTenant } from "@inferazo/db";
import { and, asc, eq, inArray } from "drizzle-orm";
import { ADMIN_ROLES, personName, type TenantContext } from "./context";
import { HttpError, notFound } from "./http";
import { db } from "./services";
import { assertTrialActive, getSettings } from "./tenants";

/**
 * The Tasks page (rules and storage: packages/bots/src/tasks.ts, packages/db/src/work-schema.ts).
 *
 *   read, add, change, move   every member of the workspace (it is the team's board)
 *   delete                    the person who added the card, owners and admins
 *
 * Every read and write runs inside withTenant (RLS) and also filters by tenant_id: a card id from another workspace
 * is simply not found. Handing a card to a bot starts a run, so it needs an active trial like any other run, and the
 * person must be allowed to use that bot (bot sharing; createRun and the bot_run_access trigger check it).
 */
const actor = (ctx: TenantContext): TaskActor => ({ kind: "person", id: ctx.userId, label: personName(ctx) });

/** Typed input errors become a 400 with the sentence; a switched-off bot too. */
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof TaskInputError || e instanceof BotInputError) throw new HttpError(400, e.message, "invalid");
    if (e instanceof BotAccessError) throw new HttpError(403, e.message, "bot_access");
    throw e;
  }
}

async function runsOf(tx: Tx, tenantId: string, list: Task[]) {
  const ids = [...new Set(list.map((t) => t.runId).filter((x): x is string => !!x))];
  if (!ids.length) return new Map<string, { status: string; result: string | null; error: string | null }>();
  const rows = await tx
    .select({ id: botRuns.id, status: botRuns.status, result: botRuns.result, error: botRuns.error })
    .from(botRuns)
    .where(and(eq(botRuns.tenantId, tenantId), inArray(botRuns.id, ids)));
  return new Map(rows.map((r) => [r.id, { status: r.status, result: r.result, error: r.error }]));
}

const view = (ctx: TenantContext, t: Task, run?: { status: string; result: string | null; error: string | null }) => ({
  ...t,
  run:
    t.runId && run
      ? { id: t.runId, status: run.status, result: run.result?.slice(0, 2000) ?? null, error: run.error }
      : null,
  canDelete: t.createdBy === ctx.userId || (ADMIN_ROLES as readonly string[]).includes(ctx.role),
});

/** The board, the people and the bots a card can be given to. */
export async function board(ctx: TenantContext) {
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const list = await listTasks(tx, ctx.tenantId);
    const runs = await runsOf(tx, ctx.tenantId, list);
    const people = await taskPeople(tx, ctx.tenantId);
    // Only the bots this person may use (bot sharing) can be given a card by them.
    const allBots = await tx
      .select({ id: bots.id, name: bots.name, enabled: bots.enabled, access: bots.access })
      .from(bots)
      .where(eq(bots.tenantId, ctx.tenantId))
      .orderBy(asc(bots.name));
    const botList: { id: string; name: string; enabled: boolean }[] = [];
    for (const { access, ...b } of allBots)
      if (await mayUseBot(tx, ctx.tenantId, { access }, ctx.userId, ctx.role)) botList.push(b);
    return {
      tasks: list.map((t) => view(ctx, t, t.runId ? runs.get(t.runId) : undefined)),
      people,
      bots: botList,
      me: ctx.userId,
    };
  });
}

async function one(ctx: TenantContext, tx: Tx, t: Task) {
  return view(ctx, t, t.runId ? (await runsOf(tx, ctx.tenantId, [t])).get(t.runId) : undefined);
}

const origin = () => loadConfig().appUrl.replace(/\/$/, "");

export async function addTask(ctx: TenantContext, raw: Record<string, unknown>) {
  return guarded(() =>
    withTenant(db(), ctx.tenantId, async (tx) => {
      const fields = cleanTaskFields({ ...raw, title: raw?.title ?? "" }, origin());
      const owner = await resolveOwner(tx, ctx.tenantId, raw?.owner);
      if (owner.ownerType === "bot" && (fields.status ?? "todo") === "todo")
        assertTrialActive(await getSettings(tx, ctx.tenantId));
      return one(ctx, tx, await createTask(tx, ctx.tenantId, actor(ctx), { ...fields, owner }));
    }),
  );
}

/** Change or move a card: any of the fields, `owner` ({ type, id } or null) and `index` (its place in the column). */
export async function changeTask(ctx: TenantContext, id: string, raw: Record<string, unknown>) {
  return guarded(() =>
    withTenant(db(), ctx.tenantId, async (tx) => {
      const fields = cleanTaskFields(raw ?? {}, origin());
      const owner = raw?.owner !== undefined ? await resolveOwner(tx, ctx.tenantId, raw.owner) : undefined;
      const index =
        typeof raw?.index === "number" && Number.isInteger(raw.index) && raw.index >= 0 ? raw.index : undefined;
      if (owner?.ownerType === "bot") assertTrialActive(await getSettings(tx, ctx.tenantId));
      const t = await updateTask(tx, ctx.tenantId, actor(ctx), id, { ...fields, owner, index });
      if (!t) throw notFound();
      return one(ctx, tx, t);
    }),
  );
}

export async function removeTask(ctx: TenantContext, id: string) {
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const [t] = await tx
      .select({ createdBy: tasks.createdBy })
      .from(tasks)
      .where(and(eq(tasks.tenantId, ctx.tenantId), eq(tasks.id, id)));
    if (!t) throw notFound();
    if (t.createdBy !== ctx.userId && !(ADMIN_ROLES as readonly string[]).includes(ctx.role))
      throw new HttpError(403, "Only the person who added a task or an admin can delete it", "forbidden");
    await deleteTask(tx, ctx.tenantId, actor(ctx), id);
  });
}

/** "Start" on a card a bot owns: a new run with the card as the instruction. */
export async function startTask(ctx: TenantContext, id: string) {
  return guarded(() =>
    withTenant(db(), ctx.tenantId, async (tx) => {
      const [t] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.tenantId, ctx.tenantId), eq(tasks.id, id)));
      if (!t) throw notFound();
      assertTrialActive(await getSettings(tx, ctx.tenantId));
      const [busy] = t.runId
        ? await tx
            .select({ status: botRuns.status })
            .from(botRuns)
            .where(and(eq(botRuns.tenantId, ctx.tenantId), eq(botRuns.id, t.runId)))
        : [];
      if (busy && ["queued", "running", "waiting_approval"].includes(busy.status))
        throw new HttpError(409, "The bot is already working on this task", "busy");
      return one(ctx, tx, await startTaskRun(tx, ctx.tenantId, t, actor(ctx)));
    }),
  );
}
