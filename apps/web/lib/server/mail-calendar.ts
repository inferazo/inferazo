import { isCheckin } from "@inferazo/bots/checkins";
import { mayUseBot, nextRoutineTime } from "@inferazo/bots/web";
import { botApprovals, botRuns, bots, meetingSessions, routines, type Tx, withTenant } from "@inferazo/db";
import { and, desc, eq, gte, inArray, or } from "drizzle-orm";
import { groupThreads, isoOf, type MailThread, type MessageSummary, sameInstant, weekStart } from "@/lib/mail-calendar";
import { ADMIN_ROLES, type TenantContext } from "./context";
import { HttpError } from "./http";
import { callConnector, type Reachable, reachable } from "./mailboxes";
import { db } from "./services";

/**
 * The Mail and Calendar views. Read-only: every mailbox and calendar read goes through the MCP gateway as the signed-in
 * person (only connectors an admin gave them, with their scope, in the activity log) and nothing is copied into the
 * database. The one thing a person can do here is decide a bot's waiting draft or event, which uses the existing
 * approvals (POST /api/bots/approvals/<id>), so sending still goes through approvals.
 *
 *   Mail       threads of one mailbox (grouped by subject), one message on request, and bots' drafts for that
 *              mailbox that wait for a person, shown inline on the thread they answer.
 *   Calendar   one week of every calendar this person may read, marked with "Inferazo notes" (their own meeting
 *              bot sessions for that event), events a bot made (an approved create_event), bots' events waiting
 *              for approval, and the scheduled routines of bots this person may use.
 */
const isAdmin = (ctx: TenantContext) => (ADMIN_ROLES as readonly string[]).includes(ctx.role);

const MAILBOX_LIMIT = 50;
const CALENDARS_MAX = 6;

/** A bot's waiting action, in the shape the draft card (lib/approval-card.tsx) takes. */
export interface WaitingAction {
  id: string;
  status: string;
  tool: string;
  effect: string;
  args: Record<string, unknown>;
  summary: string | null;
  reviewReason: string | null;
  editedArgs: Record<string, unknown> | null;
  botName: string;
  createdAt: string;
  /** Members decide only actions of runs they started; admins decide all (as on Approvals). */
  canDecide: boolean;
}

/** Bots' pending actions on these connectors' tools that this person may see. */
async function waiting(tx: Tx, ctx: TenantContext, tools: string[]): Promise<WaitingAction[]> {
  if (!tools.length) return [];
  const rows = await tx
    .select({
      id: botApprovals.id,
      status: botApprovals.status,
      tool: botApprovals.tool,
      effect: botApprovals.effect,
      args: botApprovals.args,
      summary: botApprovals.summary,
      reviewReason: botApprovals.reviewReason,
      editedArgs: botApprovals.editedArgs,
      createdAt: botApprovals.createdAt,
      botName: bots.name,
      access: bots.access,
      runBy: botRuns.createdBy,
    })
    .from(botApprovals)
    .innerJoin(bots, and(eq(bots.tenantId, botApprovals.tenantId), eq(bots.id, botApprovals.botId)))
    .innerJoin(botRuns, and(eq(botRuns.tenantId, botApprovals.tenantId), eq(botRuns.id, botApprovals.runId)))
    .where(
      and(
        eq(botApprovals.tenantId, ctx.tenantId),
        eq(botApprovals.status, "pending"),
        inArray(botApprovals.tool, tools),
      ),
    )
    .orderBy(desc(botApprovals.createdAt))
    .limit(100);
  const out: WaitingAction[] = [];
  for (const r of rows) {
    const mine = r.runBy === ctx.userId;
    if (!isAdmin(ctx) && !mine && !(await mayUseBot(tx, ctx.tenantId, r, ctx.userId, ctx.role))) continue;
    out.push({
      id: r.id,
      status: r.status,
      tool: r.tool,
      effect: r.effect,
      args: (r.args ?? {}) as Record<string, unknown>,
      summary: r.summary,
      reviewReason: r.reviewReason,
      editedArgs: (r.editedArgs ?? null) as Record<string, unknown> | null,
      botName: r.botName,
      createdAt: r.createdAt.toISOString(),
      canDecide: isAdmin(ctx) || mine,
    });
  }
  return out;
}

const box = (b: Reachable) => ({ id: b.id, name: b.name, kind: b.kind });

// ---------------------------------------------------------------------------------------------------------------
// Mail
// ---------------------------------------------------------------------------------------------------------------

export interface InboxThread extends MailThread {
  /** Bots' drafts answering a message of this thread. */
  drafts: WaitingAction[];
}

/** One mailbox's threads (newest first), with bots' waiting drafts on the threads they answer. */
export async function inbox(ctx: TenantContext, f: { box?: string | null; q?: string | null }) {
  const boxes = await reachable(ctx, "mail", "list_messages");
  const b = boxes.find((x) => x.id === f.box) ?? (f.box ? undefined : boxes[0]);
  if (f.box && !b) throw new HttpError(404, "No such mailbox, or you may not read it", "no_mailbox");
  if (!b) return { mailboxes: [], box: null, threads: [] as InboxThread[], otherDrafts: [] as WaitingAction[] };
  const q = (f.q ?? "").trim().slice(0, 200);
  const msgs = q
    ? await callConnector<MessageSummary[]>(ctx, b.handle, "search_messages", { query: q, limit: MAILBOX_LIMIT })
    : await callConnector<MessageSummary[]>(ctx, b.handle, "list_messages", { limit: MAILBOX_LIMIT });
  const threads: InboxThread[] = groupThreads(Array.isArray(msgs) ? msgs : []).map((t) => ({ ...t, drafts: [] }));
  const drafts = await withTenant(db(), ctx.tenantId, (tx) =>
    waiting(tx, ctx, [`${b.handle}.draft_reply`, `${b.handle}.send_message`]),
  );
  const byMessage = new Map<string, InboxThread>();
  for (const t of threads) for (const m of t.messages) byMessage.set(m.id, t);
  const otherDrafts: WaitingAction[] = [];
  for (const d of drafts) {
    const a = d.editedArgs ?? d.args;
    const t = byMessage.get(String(a.id ?? a.inReplyToId ?? ""));
    if (t) t.drafts.push(d);
    else otherDrafts.push(d);
  }
  return { mailboxes: boxes.map(box), box: box(b), threads, otherDrafts };
}

/** One message of a mailbox this person may read: headers, plain-text body and attachment names. */
export async function readMessage(ctx: TenantContext, boxId: string, id: string) {
  const b = (await reachable(ctx, "mail", "read_message")).find((x) => x.id === boxId);
  if (!b) throw new HttpError(404, "No such mailbox, or you may not read it", "no_mailbox");
  if (!id || id.length > 500) throw new HttpError(400, "Say which message", "invalid");
  return { message: await callConnector(ctx, b.handle, "read_message", { id }) };
}

// ---------------------------------------------------------------------------------------------------------------
// Calendar
// ---------------------------------------------------------------------------------------------------------------

export interface CalendarEntry {
  /** "event": in a calendar. "waiting": a bot's event waiting for approval. "routine": a bot's scheduled run. */
  kind: "event" | "waiting" | "routine";
  id: string;
  title: string;
  start: string;
  end: string;
  calendar: string | null;
  location: string;
  /** This person's meeting bot took notes of it; the note to open, when there is one. */
  notes: { meetingId: string; status: string; scribeNoteId: string | null } | null;
  /** The bot that put it there (an approved create_event, a waiting one, a routine). */
  bot: string | null;
  approval: WaitingAction | null;
}

interface CalEvent {
  id: string;
  subject: string;
  start: string;
  end: string;
  location?: string;
}

const DAY = 86_400_000;

/** A week of everything this person may see, from `from` (an ISO instant; default: this week's Monday, UTC). */
export async function calendarWeek(ctx: TenantContext, fromRaw?: string | null) {
  const fromIso = isoOf(fromRaw) || `${weekStart()}T00:00:00.000Z`;
  const from = new Date(fromIso);
  const to = new Date(from.getTime() + 7 * DAY);
  const cals = (await reachable(ctx, "calendar", "list_events")).slice(0, CALENDARS_MAX);
  const entries: CalendarEntry[] = [];
  const errors: string[] = [];
  const found: { cal: Reachable; e: CalEvent }[] = [];
  for (const cal of cals) {
    try {
      const list = await callConnector<CalEvent[]>(ctx, cal.handle, "list_events", {
        from: from.toISOString(),
        to: to.toISOString(),
        limit: 100,
      });
      for (const e of Array.isArray(list) ? list : []) if (e && typeof e.id === "string") found.push({ cal, e });
    } catch (e) {
      errors.push(`${cal.name}: ${(e as Error).message}`);
    }
  }

  await withTenant(db(), ctx.tenantId, async (tx) => {
    // "Inferazo notes": this person's meeting bot sessions for these events.
    const ids = found.map((x) => x.e.id);
    const sessions = ids.length
      ? await tx
          .select({
            id: meetingSessions.id,
            eventId: meetingSessions.eventId,
            status: meetingSessions.status,
            scribeNoteId: meetingSessions.scribeNoteId,
          })
          .from(meetingSessions)
          .where(
            and(
              eq(meetingSessions.tenantId, ctx.tenantId),
              eq(meetingSessions.createdBy, ctx.userId),
              inArray(meetingSessions.eventId, ids),
            ),
          )
      : [];
    // Events a bot made: approved create_event calls on these calendars in the last 90 days.
    const made = cals.length
      ? await tx
          .select({ args: botApprovals.args, editedArgs: botApprovals.editedArgs, botName: bots.name })
          .from(botApprovals)
          .innerJoin(bots, and(eq(bots.tenantId, botApprovals.tenantId), eq(bots.id, botApprovals.botId)))
          .where(
            and(
              eq(botApprovals.tenantId, ctx.tenantId),
              inArray(
                botApprovals.tool,
                cals.map((c) => `${c.handle}.create_event`),
              ),
              or(eq(botApprovals.status, "approved"), eq(botApprovals.status, "done")),
              gte(botApprovals.createdAt, new Date(Date.now() - 90 * DAY)),
            ),
          )
          .limit(500)
      : [];
    for (const { cal, e } of found) {
      const s = sessions.find((x) => x.eventId === e.id);
      const by = made.find((m) => {
        const a = (m.editedArgs ?? m.args ?? {}) as Record<string, unknown>;
        return String(a.subject ?? a.title ?? "") === e.subject && sameInstant(a.start, e.start);
      });
      entries.push({
        kind: "event",
        id: `${cal.id}:${e.id}`,
        title: e.subject || "(no title)",
        start: e.start,
        end: e.end,
        calendar: cal.name,
        location: e.location ?? "",
        notes: s ? { meetingId: s.id, status: s.status, scribeNoteId: s.scribeNoteId } : null,
        bot: by?.botName ?? null,
        approval: null,
      });
    }
    // Bots' events waiting for a person, at the time they ask for.
    for (const a of await waiting(
      tx,
      ctx,
      cals.map((c) => `${c.handle}.create_event`),
    )) {
      const args = a.editedArgs ?? a.args;
      const start = isoOf(String(args.start ?? ""));
      if (!start || start < from.toISOString() || start >= to.toISOString()) continue;
      entries.push({
        kind: "waiting",
        id: `approval:${a.id}`,
        title: String(args.subject ?? args.title ?? "An event"),
        start,
        end: isoOf(String(args.end ?? "")) || start,
        calendar: cals.find((c) => a.tool === `${c.handle}.create_event`)?.name ?? null,
        location: String(args.location ?? ""),
        notes: null,
        bot: a.botName,
        approval: a,
      });
    }
    // Scheduled routines of bots this person may use: each run that falls in the week. Not first-week check-ins:
    // they are an hourly schedule that posts only while the person is active (checkins.ts), so they filled the
    // week with 24 "First-week check-ins" a day (seen live, 21 Dec 2026) without being appointments.
    const rs = await tx
      .select({
        id: routines.id,
        name: routines.name,
        config: routines.config,
        trigger: routines.trigger,
        cron: routines.cron,
        nightOnly: routines.nightOnly,
        enabled: routines.enabled,
        timezone: routines.timezone,
        runAt: routines.runAt,
        botName: bots.name,
        access: bots.access,
      })
      .from(routines)
      .innerJoin(bots, and(eq(bots.tenantId, routines.tenantId), eq(bots.id, routines.botId)))
      .where(and(eq(routines.tenantId, ctx.tenantId), eq(routines.enabled, true), eq(routines.trigger, "schedule")))
      .limit(200);
    for (const r of rs) {
      if (isCheckin(r) || !(await mayUseBot(tx, ctx.tenantId, r, ctx.userId, ctx.role))) continue;
      let t = nextRoutineTime(r, new Date(from.getTime() - 1));
      for (let n = 0; t && t < to && n < 30; n++) {
        entries.push({
          kind: "routine",
          id: `routine:${r.id}:${t.toISOString()}`,
          title: r.name,
          start: t.toISOString(),
          end: t.toISOString(),
          calendar: null,
          location: "",
          notes: null,
          bot: r.botName,
          approval: null,
        });
        t = r.cron ? nextRoutineTime(r, t) : null;
      }
    }
  });
  entries.sort((a, b) => (isoOf(a.start) || a.start).localeCompare(isoOf(b.start) || b.start));
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    calendars: cals.map(box),
    entries,
    errors,
  };
}
