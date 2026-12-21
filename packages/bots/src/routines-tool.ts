/**
 * Built-in "Routines" tools: a bot asked in chat ("@kimi every weekday at 9 post a summary of new documents here")
 * can list its own routines, ask for a new one, and pause or delete one of its own.
 *
 * - The tenant, the bot and the room always come from the run (GatewayCallContext + the run row), never from the
 *   model's arguments: there is no tenant, bot or room argument.
 * - create_routine has the "submit" effect, which always waits for a person (ALWAYS_APPROVE). Until an admin
 *   approves it in Approvals nothing is saved, so an unapproved routine can never fire. The approval shows the
 *   schedule in plain words, the time zone, the instructions and the room (describeCall).
 * - The schedule's clock is the run's: its routine's zone, else the workspace's, else UTC (runTimeZone).
 * - Like Grok Bot, a routine made, paused or deleted from a chat leaves a small system line in that chat
 *   ("Created routine ⏱ Morning summary"), so the conversation shows what changed (routineLine).
 */
import {
  botRuns,
  connectors,
  type Db,
  logActivity,
  rooms,
  routines,
  type Tx,
  tenantSettings,
  withTenant,
} from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { describeInstant, isValidTimeZone } from "./cron";
import type { GatewayCallContext, GatewayResult, McpGateway } from "./gateway";
import { describeOnce, describeSchedule, onceToInstant, type ScheduleSpec, specToCron } from "./schedule";
import { nextRoutineTime, postRoomMessage } from "./service";
import { cleanTriggerConfig, describeTrigger, FILE_KINDS, MAIL_KINDS, siteAllowList } from "./triggers";
import type { ToolDef } from "./types";

export const ROUTINES_CONNECTOR = "routines";
export const ROUTINES_LABEL = "Routines (new ones wait for an admin)";

const scheduleSchema = {
  type: "object",
  description:
    'When it runs, on the office clock. kind: "weekdays" | "daily" (with time "09:00"), "weekly" (days 0=Sunday..6' +
    ' and time), "monthly" (day 1-28 and time), "every" (minutes 5, 10, 15, 30 or 60), "once" (at "2026-12-18T09:30").',
  properties: {
    kind: { type: "string", enum: ["weekdays", "daily", "weekly", "monthly", "every", "once"] },
    time: { type: "string", description: "HH:MM, 24-hour" },
    days: { type: "array", items: { type: "integer", minimum: 0, maximum: 6 } },
    day: { type: "integer", minimum: 1, maximum: 28 },
    minutes: { type: "integer", enum: [5, 10, 15, 30, 60] },
    at: { type: "string", description: "YYYY-MM-DDTHH:MM for a one-off" },
  },
  required: ["kind"],
  additionalProperties: false,
};

export const ROUTINES_TOOLS: ToolDef[] = [
  {
    name: `${ROUTINES_CONNECTOR}.list_routines`,
    connector: ROUTINES_CONNECTOR,
    effect: "read",
    description: "List your own routines: id, name, when they run, whether they are paused, and the next run.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: `${ROUTINES_CONNECTOR}.create_routine`,
    connector: ROUTINES_CONNECTOR,
    effect: "submit",
    description:
      "Set up a routine for yourself: you will do `instructions` on `schedule` and post the result in the room you " +
      "were asked in. An admin must approve it before it is saved or runs; tell the person it waits in Approvals.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Short name, e.g. Morning document summary" },
        instructions: { type: "string", description: "What to do each time, in plain words" },
        schedule: scheduleSchema,
      },
      required: ["name", "instructions", "schedule"],
      additionalProperties: false,
    },
  },
  {
    name: `${ROUTINES_CONNECTOR}.create_trigger`,
    connector: ROUTINES_CONNECTOR,
    effect: "submit",
    description:
      "Set up a trigger for yourself: you will do `instructions` each time something happens and post the result in " +
      'the room you were asked in. kind: "email.new" (a new email in `mailbox`, the connector name of a mailbox you ' +
      'can use; optional from, subjectContains, hasAttachment), "email.bot" (an email to your own address; optional ' +
      'from, subjectContains), "webhook" (another system calls a web address; an ' +
      'admin gets the address on the Routines page), "document.new" (a file added to the workspace documents; optional ' +
      'nameContains), "watch.folder" (a new or changed file in `drive`, a drive connector name, optional folder), ' +
      '"watch.url" (a web page changes; url, everyMinutes >= 15; allowed sites only). An admin must approve it first.',
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Short name, e.g. New invoices by email" },
        instructions: { type: "string", description: "What to do each time, in plain words" },
        kind: {
          type: "string",
          enum: ["email.new", "email.bot", "webhook", "document.new", "watch.folder", "watch.url"],
        },
        mailbox: { type: "string" },
        from: { type: "string" },
        subjectContains: { type: "string" },
        hasAttachment: { type: "boolean" },
        nameContains: { type: "string" },
        drive: { type: "string" },
        folder: { type: "string" },
        url: { type: "string" },
        everyMinutes: { type: "integer", minimum: 15 },
      },
      required: ["name", "instructions", "kind"],
      additionalProperties: false,
    },
  },
  {
    name: `${ROUTINES_CONNECTOR}.pause_routine`,
    connector: ROUTINES_CONNECTOR,
    effect: "write",
    description: "Pause one of your own routines by the id list_routines gave.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: `${ROUTINES_CONNECTOR}.delete_routine`,
    connector: ROUTINES_CONNECTOR,
    effect: "delete",
    description: "Delete one of your own routines or triggers by the id list_routines gave, when a person asks.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
];

/** The chat line Grok Bot shows when a routine changes ("Created routine ⏱ Morning summary"). */
export function routineLineText(verb: "Created" | "Paused" | "Deleted", name: string): string {
  return `${verb} routine ⏱ ${name}`;
}

/** Post that line into the room the run was in (none for a run outside a room). */
async function routineLine(tx: Tx, ctx: GatewayCallContext, roomId: string | null, text: string) {
  if (!roomId) return;
  await postRoomMessage(tx, ctx.tenantId, { roomId, authorType: "system", authorName: "Routines", body: text });
}

interface RunPlace {
  roomId: string | null;
  roomTitle: string | null;
  tz: string;
}

async function runPlace(tx: Tx, ctx: GatewayCallContext): Promise<RunPlace> {
  const [run] = await tx
    .select({ roomId: botRuns.roomId, routineId: botRuns.routineId })
    .from(botRuns)
    .where(and(eq(botRuns.tenantId, ctx.tenantId), eq(botRuns.id, ctx.runId), eq(botRuns.botId, ctx.botId)));
  if (!run) throw new Error("run not found");
  const [room] = run.roomId
    ? await tx
        .select({ title: rooms.title })
        .from(rooms)
        .where(and(eq(rooms.tenantId, ctx.tenantId), eq(rooms.id, run.roomId)))
    : [];
  const [rt] = run.routineId
    ? await tx
        .select({ tz: routines.timezone })
        .from(routines)
        .where(and(eq(routines.tenantId, ctx.tenantId), eq(routines.id, run.routineId)))
    : [];
  const [ws] = await tx
    .select({ tz: tenantSettings.timezone })
    .from(tenantSettings)
    .where(eq(tenantSettings.tenantId, ctx.tenantId));
  const tz = [rt?.tz, ws?.tz].find((z): z is string => !!z && isValidTimeZone(z)) ?? "UTC";
  return { roomId: run.roomId ?? null, roomTitle: room?.title ?? null, tz };
}

/** The routine a create_routine call asks for, checked; throws a sentence the bot can pass on. */
export function routineFromArgs(args: Record<string, unknown>, tz: string, now = new Date()) {
  const name = String(args.name ?? "").trim();
  if (!name || name.length > 80) throw new Error("Give the routine a name (up to 80 characters)");
  const instructions = String(args.instructions ?? "").trim();
  if (!instructions || instructions.length > 4000) throw new Error("Say what to do each time (up to 4000 characters)");
  const spec = args.schedule as ScheduleSpec | undefined;
  if (!spec || typeof spec !== "object" || typeof spec.kind !== "string") throw new Error("Say when it runs");
  if (spec.kind === "custom") throw new Error("Use a plain schedule (weekdays, daily, weekly, monthly, every, once)");
  if (spec.kind === "once") {
    const runAt = onceToInstant(spec, tz, now);
    return { name, instructions, cron: null, runAt, when: describeOnce(runAt, tz) };
  }
  const cron = specToCron(spec);
  return { name, instructions, cron, runAt: null, when: describeSchedule(cron, tz) };
}

/** What the approval card says, so a person approves the routine itself and not a blob of arguments. */
export function describeRoutineRequest(
  r: { name: string; instructions: string; when: string },
  place: Pick<RunPlace, "roomTitle" | "tz">,
): string {
  return [
    `New routine "${r.name}": ${r.when}.`,
    place.roomTitle ? `Posts in #${place.roomTitle}.` : "Results go to run history (no room).",
    `Each time: ${r.instructions.slice(0, 400)}`,
  ].join(" ");
}

async function list(tx: Tx, ctx: GatewayCallContext): Promise<GatewayResult> {
  const rs = await tx
    .select()
    .from(routines)
    .where(and(eq(routines.tenantId, ctx.tenantId), eq(routines.botId, ctx.botId)));
  if (!rs.length) return { content: "You have no routines." };
  return {
    content: JSON.stringify(
      rs.map((r) => ({
        id: r.id,
        name: r.name,
        when: r.cron
          ? describeSchedule(r.cron, r.timezone)
          : r.runAt
            ? describeOnce(r.runAt, r.timezone)
            : describeTrigger(r.trigger, r.config),
        paused: !r.enabled,
        next: r.nextRunAt && r.enabled ? describeInstant(r.nextRunAt, r.timezone) : null,
      })),
    ),
  };
}

async function create(tx: Tx, ctx: GatewayCallContext, args: Record<string, unknown>): Promise<GatewayResult> {
  // Runs only after a person approved (the broker calls it with actor "user:<id>"); refuse anything else.
  const approver = /^user:(.+)$/.exec(ctx.actor)?.[1];
  if (!approver) return { content: "A new routine needs a person's approval first.", isError: true };
  const place = await runPlace(tx, ctx);
  const r = routineFromArgs(args, place.tz);
  const row = {
    id: crypto.randomUUID(),
    tenantId: ctx.tenantId,
    botId: ctx.botId,
    name: r.name,
    trigger: "schedule",
    cron: r.cron,
    runAt: r.runAt,
    timezone: place.tz,
    instructions: r.instructions,
    roomId: place.roomId,
    enabled: true,
    nightOnly: false,
    createdBy: approver,
  };
  const nextRunAt = nextRoutineTime(row);
  await tx.insert(routines).values({ ...row, nextRunAt });
  await logActivity(tx, {
    tenantId: ctx.tenantId,
    actorId: approver,
    action: "routine.create",
    targetType: "routine",
    targetId: row.id,
    detail: { name: r.name, schedule: r.when, botId: ctx.botId, runId: ctx.runId, by: "bot", approvedBy: approver },
  });
  await routineLine(tx, ctx, place.roomId, routineLineText("Created", r.name));
  return {
    content: `Routine "${r.name}" is set up: ${r.when}.${nextRunAt ? ` First run: ${describeInstant(nextRunAt, place.tz)}.` : ""}`,
  };
}

/** The trigger a create_trigger call asks for, checked against this tenant; throws a sentence the bot can pass on. */
export async function triggerFromArgs(
  tx: Tx,
  tenantId: string,
  args: Record<string, unknown>,
  mode: "saas" | "onprem",
) {
  const name = String(args.name ?? "").trim();
  if (!name || name.length > 80) throw new Error("Give the trigger a name (up to 80 characters)");
  const instructions = String(args.instructions ?? "").trim();
  if (!instructions || instructions.length > 4000) throw new Error("Say what to do each time (up to 4000 characters)");
  const kind = String(args.kind ?? "");
  let connectorName: string | undefined;
  const raw: Record<string, unknown> = { ...args };
  if (kind === "email.new" || kind === "watch.folder") {
    const handle = String((kind === "email.new" ? args.mailbox : args.drive) ?? "");
    const kinds = kind === "email.new" ? MAIL_KINDS : FILE_KINDS;
    const [c] = await tx
      .select()
      .from(connectors)
      .where(and(eq(connectors.tenantId, tenantId), eq(connectors.handle, handle)));
    if (!c || !kinds.includes(c.kind) || c.status !== "ready")
      throw new Error(kind === "email.new" ? "Name a connected mailbox" : "Name a connected drive");
    raw.connectorId = c.id;
    connectorName = c.name;
  }
  if (kind === "webhook") raw.hmac = true;
  const allow = kind === "watch.url" ? await siteAllowList(tx, tenantId, mode) : [];
  const config = cleanTriggerConfig(kind, raw, { allow });
  return { name, instructions, trigger: kind, config, when: describeTrigger(kind, config, connectorName) };
}

async function createTrigger(
  tx: Tx,
  ctx: GatewayCallContext,
  args: Record<string, unknown>,
  mode: "saas" | "onprem",
): Promise<GatewayResult> {
  const approver = /^user:(.+)$/.exec(ctx.actor)?.[1];
  if (!approver) return { content: "A new trigger needs a person's approval first.", isError: true };
  const place = await runPlace(tx, ctx);
  const t = await triggerFromArgs(tx, ctx.tenantId, args, mode);
  const id = crypto.randomUUID();
  const polled = ["email.new", "watch.folder", "watch.url"].includes(t.trigger);
  await tx.insert(routines).values({
    id,
    tenantId: ctx.tenantId,
    botId: ctx.botId,
    name: t.name,
    trigger: t.trigger,
    config: t.config,
    deliver: "room",
    timezone: place.tz,
    instructions: t.instructions,
    roomId: place.roomId,
    enabled: true,
    nightOnly: false,
    nextRunAt: polled ? new Date() : null,
    createdBy: approver,
  });
  await logActivity(tx, {
    tenantId: ctx.tenantId,
    actorId: approver,
    action: "routine.create",
    targetType: "routine",
    targetId: id,
    detail: { name: t.name, schedule: t.when, botId: ctx.botId, runId: ctx.runId, by: "bot", approvedBy: approver },
  });
  await routineLine(tx, ctx, place.roomId, routineLineText("Created", t.name));
  return {
    content:
      `Trigger "${t.name}" is set up: ${t.when}.` +
      (t.trigger === "webhook" ? " An admin gets its web address and signing secret on the Routines page." : ""),
  };
}

async function pause(tx: Tx, ctx: GatewayCallContext, args: Record<string, unknown>): Promise<GatewayResult> {
  const id = String(args.id ?? "");
  const [r] = await tx
    .update(routines)
    .set({ enabled: false, nextRunAt: null })
    .where(and(eq(routines.tenantId, ctx.tenantId), eq(routines.botId, ctx.botId), eq(routines.id, id)))
    .returning();
  if (!r) return { content: "No routine of yours has that id.", isError: true };
  await logActivity(tx, {
    tenantId: ctx.tenantId,
    actorEmail: `bot:${ctx.botId}`,
    action: "routine.update",
    targetType: "routine",
    targetId: r.id,
    detail: { name: r.name, enabled: false, by: "bot", runId: ctx.runId },
  });
  const place = await runPlace(tx, ctx);
  await routineLine(tx, ctx, place.roomId, routineLineText("Paused", r.name));
  return { content: `Paused "${r.name}".` };
}

async function remove(tx: Tx, ctx: GatewayCallContext, args: Record<string, unknown>): Promise<GatewayResult> {
  const id = String(args.id ?? "");
  const [r] = await tx
    .delete(routines)
    .where(and(eq(routines.tenantId, ctx.tenantId), eq(routines.botId, ctx.botId), eq(routines.id, id)))
    .returning();
  if (!r) return { content: "No routine of yours has that id.", isError: true };
  await logActivity(tx, {
    tenantId: ctx.tenantId,
    actorEmail: `bot:${ctx.botId}`,
    action: "routine.delete",
    targetType: "routine",
    targetId: r.id,
    detail: { name: r.name, by: "bot", runId: ctx.runId },
  });
  const place = await runPlace(tx, ctx);
  await routineLine(tx, ctx, place.roomId, routineLineText("Deleted", r.name));
  return { content: `Deleted "${r.name}".` };
}

/** Adds the routines tools in front of another gateway. Calls to "routines.*" never reach it. */
export class RoutinesGateway implements McpGateway {
  constructor(
    private readonly db: Db,
    private readonly inner: McpGateway,
    private readonly mode: "saas" | "onprem" = "onprem",
  ) {}

  async listTools(tenantId: string): Promise<ToolDef[]> {
    const rest = (await this.inner.listTools(tenantId)).filter((t) => t.connector !== ROUTINES_CONNECTOR);
    return [...ROUTINES_TOOLS, ...rest];
  }

  async callTool(ctx: GatewayCallContext, name: string, args: Record<string, unknown>): Promise<GatewayResult> {
    if (!name.startsWith(`${ROUTINES_CONNECTOR}.`)) return this.inner.callTool(ctx, name, args);
    try {
      return await withTenant(this.db, ctx.tenantId, (tx) => {
        if (name === ROUTINES_TOOLS[0]!.name) return list(tx, ctx);
        if (name === ROUTINES_TOOLS[1]!.name) return create(tx, ctx, args);
        if (name === ROUTINES_TOOLS[2]!.name) return createTrigger(tx, ctx, args, this.mode);
        if (name === ROUTINES_TOOLS[3]!.name) return pause(tx, ctx, args);
        if (name === ROUTINES_TOOLS[4]!.name) return remove(tx, ctx, args);
        return Promise.resolve({ content: `Unknown tool ${name}`, isError: true });
      });
    } catch (e) {
      return { content: `Could not do that: ${(e as Error).message}`, isError: true };
    }
  }

  async describeCall(ctx: GatewayCallContext, name: string, args: Record<string, unknown>) {
    if (name === `${ROUTINES_CONNECTOR}.create_routine`) {
      const place = await withTenant(this.db, ctx.tenantId, (tx) => runPlace(tx, ctx));
      return describeRoutineRequest(routineFromArgs(args, place.tz), place);
    }
    if (name === `${ROUTINES_CONNECTOR}.create_trigger`) {
      return withTenant(this.db, ctx.tenantId, async (tx) => {
        const place = await runPlace(tx, ctx);
        const t = await triggerFromArgs(tx, ctx.tenantId, args, this.mode);
        return [
          `New trigger "${t.name}": ${t.when}.`,
          place.roomTitle ? `Posts in #${place.roomTitle}.` : "Results go to run history (no room).",
          `Each time: ${t.instructions.slice(0, 400)}`,
        ].join(" ");
      });
    }
    return this.inner.describeCall?.(ctx, name, args) ?? null;
  }
}
