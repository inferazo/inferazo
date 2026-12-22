/**
 * The bot worker: claims jobs from the Postgres queue, runs each bot in its sandbox, starts scheduled
 * routines, expires unanswered approvals and runs scribe jobs. One process; several can share the queue.
 */
import { log, SYSTEM_TENANT, tenantLogger } from "@inferazo/core";
import {
  botJobs,
  botRuns,
  type Db,
  deliverRoutineReport,
  logActivity,
  type ReportMail,
  roomMessages,
  routines,
  triggerEvents,
  withTenant,
} from "@inferazo/db";
import { and, eq, sql } from "drizzle-orm";
import { afterBotMailRun, type BotMailSender, settleEmailReplies } from "./botmail";
import type { BotBroker } from "./broker";
import { afterChatRun, type ChatSender } from "./chat";
import { checkinGate, endCheckins, isCheckin } from "./checkins";
import type { Sandbox } from "./sandbox";
import { createRun, enqueueJob, nextRoutineTime, postRoomMessage, type Routine } from "./service";
import {
  fireRoutine,
  POLLED_TRIGGERS,
  pollMinutes,
  pollTrigger,
  recordSkipped,
  routineGate,
  type TriggerSources,
} from "./triggers";

export type JobHandler = (job: { id: string; tenantId: string; refId: string }) => Promise<void>;

export interface WorkerOptions {
  db: Db;
  broker: BotBroker;
  sandbox: Sandbox;
  /** The broker's address as the sandbox sees it, e.g. http://bot-broker:8095 */
  brokerUrlForSandbox: string;
  /** Extra job kinds, e.g. scribe. */
  handlers?: Record<string, JobHandler>;
  pollMs?: number;
  concurrency?: number;
  /** Extra periodic work (e.g. deleting scribe audio past its retention). */
  onSweep?: () => Promise<void>;
  /** Mailboxes, drives and pages for the polled triggers; without it they are only rescheduled. */
  triggerSources?: TriggerSources;
  /** Sends bots' email replies (approved, or to senders on the auto-send list). */
  mailSender?: BotMailSender;
  /** Posts answers and approval buttons back to Teams / Slack threads. */
  chatSender?: ChatSender;
  /** saas | onprem: Inferazo Cloud's rate limits and poll intervals are lower. */
  mode?: "saas" | "onprem";
  /** Scheduled reports: sends their emails (the app's mail transport); and the app's address for page links. */
  reportMail?: (m: ReportMail) => Promise<void>;
  appUrl?: string;
}

export class BotWorker {
  private stopped = false;
  private active = 0;
  private timer?: NodeJS.Timeout;
  private lastSweep = 0;

  constructor(private readonly o: WorkerOptions) {}

  /** Claim and run jobs until none are left (tests call this directly). */
  async drain(maxJobs = 100): Promise<number> {
    let n = 0;
    while (n < maxJobs) {
      const job = await this.claim();
      if (!job) break;
      await this.runJob(job);
      n++;
    }
    return n;
  }

  start() {
    const tick = async () => {
      if (this.stopped) return;
      try {
        if (Date.now() - this.lastSweep > 30_000) {
          this.lastSweep = Date.now();
          await this.sweep();
        }
        while (this.active < (this.o.concurrency ?? 2)) {
          const job = await this.claim();
          if (!job) break;
          this.active++;
          this.runJob(job).finally(() => {
            this.active--;
          });
        }
      } catch (e) {
        log.error("worker tick failed", { tenant_id: SYSTEM_TENANT, error: (e as Error).message });
      }
      this.timer = setTimeout(tick, this.o.pollMs ?? 1000);
    };
    void tick();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  /**
   * The job kinds this worker runs, as one Postgres array literal ("{run,resume,scribe}"). A JS array in Drizzle's sql
   * template becomes a list of separate parameters ("($1, $2)::text[]"), which Postgres rejects, so no job was claimed.
   */
  private kindsLiteral(): string {
    return `{${["run", "resume", ...Object.keys(this.o.handlers ?? {})].join(",")}}`;
  }

  private async claim() {
    const r = await this.o.db.execute<{
      id: string;
      tenant_id: string;
      kind: string;
      ref_id: string;
      attempts: number;
    }>(sql`select * from claim_bot_job(${this.kindsLiteral()}::text[])`);
    const j = r.rows[0];
    return j ? { id: j.id, tenantId: j.tenant_id, kind: j.kind, refId: j.ref_id, attempts: j.attempts } : null;
  }

  private async runJob(job: { id: string; tenantId: string; kind: string; refId: string; attempts: number }) {
    const tlog = tenantLogger(job.tenantId);
    let error: string | null = null;
    try {
      if (job.kind === "run") await this.execute(job.tenantId, job.refId);
      else if (job.kind === "resume") {
        // An email reply a person decided on belongs to a finished run: send it (or not); nothing resumes.
        await settleEmailReplies(this.o.db, job.tenantId, job.refId, this.o.mailSender);
        if (await this.o.broker.prepareResume(job.tenantId, job.refId))
          await this.execute(job.tenantId, job.refId, "waiting_approval");
      } else {
        const h = this.o.handlers?.[job.kind];
        if (!h) throw new Error(`no handler for job kind ${job.kind}`);
        await h(job);
      }
    } catch (e) {
      error = (e as Error).message;
      tlog.error("job failed", { job: job.id, kind: job.kind, error });
    }
    await withTenant(this.o.db, job.tenantId, (tx) =>
      tx
        .update(botJobs)
        .set({ status: error ? "failed" : "done", error })
        .where(and(eq(botJobs.tenantId, job.tenantId), eq(botJobs.id, job.id))),
    );
  }

  /** Start (or resume) a run in its sandbox and wait for it. */
  async execute(tenantId: string, runId: string, from: "queued" | "waiting_approval" = "queued") {
    const begun = await this.o.broker.beginRun(tenantId, runId, from);
    if (!begun) return;
    const exit = await this.o.sandbox.run({
      runId,
      token: begun.token,
      brokerUrl: this.o.brokerUrlForSandbox,
      maxMinutes: begun.bot.maxMinutes,
    });
    await this.o.broker.afterSandbox(tenantId, runId, exit);
    await this.deliver(tenantId, runId).catch((e) =>
      tenantLogger(tenantId).warn("trigger delivery failed", { run: runId, error: (e as Error).message }),
    );
    await afterBotMailRun(this.o.db, tenantId, runId).catch((e) =>
      tenantLogger(tenantId).warn("bot mail bookkeeping failed", { run: runId, error: (e as Error).message }),
    );
    await afterChatRun(this.o.db, tenantId, runId, this.o.chatSender).catch((e) =>
      tenantLogger(tenantId).warn("chat app answer failed", { run: runId, error: (e as Error).message }),
    );
    await deliverRoutineReport(this.o.db, tenantId, runId, {
      send: this.o.reportMail,
      appUrl: this.o.appUrl ?? "http://localhost:3000",
    }).catch((e) => tenantLogger(tenantId).warn("report delivery failed", { run: runId, error: (e as Error).message }));
  }

  /**
   * A finished run of an email trigger set to "email draft": its reply is saved as a draft answering the message
   * that started it (nothing is sent; a person sends it from the mailbox). Once per event.
   */
  async deliver(tenantId: string, runId: string) {
    const src = this.o.triggerSources;
    if (!src) return;
    const job = await withTenant(this.o.db, tenantId, async (tx) => {
      const [row] = await tx
        .select({ run: botRuns, ev: triggerEvents, r: routines })
        .from(triggerEvents)
        .innerJoin(botRuns, and(eq(botRuns.tenantId, triggerEvents.tenantId), eq(botRuns.id, triggerEvents.runId)))
        .innerJoin(
          routines,
          and(eq(routines.tenantId, triggerEvents.tenantId), eq(routines.id, triggerEvents.routineId)),
        )
        .where(
          and(eq(triggerEvents.tenantId, tenantId), eq(triggerEvents.runId, runId), eq(triggerEvents.status, "fired")),
        );
      if (row?.r.deliver !== "email_draft" || row.run.status !== "done" || !row.run.result || !row.ev.ref) return null;
      return row;
    });
    if (!job) return;
    const connectorId = String((job.r.config as { connectorId?: string }).connectorId ?? "");
    await src.connectorTool(tenantId, connectorId, "draft_reply", { id: job.ev.ref, body: job.run.result });
    await withTenant(this.o.db, tenantId, async (tx) => {
      await tx
        .update(triggerEvents)
        .set({ status: "drafted" })
        .where(and(eq(triggerEvents.tenantId, tenantId), eq(triggerEvents.id, job.ev.id)));
      await logActivity(tx, {
        tenantId,
        action: "routine.draft",
        targetType: "routine",
        targetId: job.r.id,
        detail: { name: job.r.name, runId },
      });
    });
  }

  /** Look at one polled trigger's mailbox, folder or page and fire it for what is new. */
  async poll(tenantId: string, routine: Routine) {
    const mode = this.o.mode ?? "onprem";
    const next = new Date(Date.now() + pollMinutes(routine.trigger, routine.config, mode) * 60_000);
    const src = this.o.triggerSources;
    let result: Awaited<ReturnType<typeof pollTrigger>> | null = null;
    let error: string | null = null;
    if (src) {
      try {
        result = await pollTrigger(src, tenantId, routine);
      } catch (e) {
        error = (e as Error).message.slice(0, 200);
      }
    }
    await withTenant(this.o.db, tenantId, async (tx) => {
      // Re-read: the routine may have been changed or paused while we looked.
      const [cur] = await tx
        .select()
        .from(routines)
        .where(and(eq(routines.tenantId, tenantId), eq(routines.id, routine.id)));
      if (!cur) return;
      const sameWatch =
        JSON.stringify(cur.config) === JSON.stringify(routine.config) && cur.trigger === routine.trigger;
      await tx
        .update(routines)
        .set({ nextRunAt: cur.enabled ? next : null, ...(result && sameWatch ? { state: result.state } : {}) })
        .where(and(eq(routines.tenantId, tenantId), eq(routines.id, routine.id)));
      if (error) await recordSkipped(tx, tenantId, routine.id, "error", `Could not check: ${error}`);
      if (!result || !sameWatch || !cur.enabled) return;
      for (const ev of result.events) await fireRoutine(tx, tenantId, cur, ev, mode);
    });
  }

  /** Scheduled routines, expired approvals. Cheap; runs every 30 s. */
  async sweep() {
    await this.o
      .onSweep?.()
      .catch((e) => log.error("sweep hook failed", { tenant_id: SYSTEM_TENANT, error: (e as Error).message }));
    const due = await this.o.db.execute<{ id: string; tenant_id: string }>(
      sql`select * from claim_due_routines(${20})`,
    );
    const polls: { tenantId: string; routine: Routine }[] = [];
    for (const r of due.rows) {
      await withTenant(this.o.db, r.tenant_id, async (tx) => {
        const [routine] = await tx
          .select()
          .from(routines)
          .where(and(eq(routines.tenantId, r.tenant_id), eq(routines.id, r.id)));
        if (!routine) return;
        if ((POLLED_TRIGGERS as readonly string[]).includes(routine.trigger)) {
          polls.push({ tenantId: r.tenant_id, routine });
          return;
        }
        // Skipped (out of budget, paused): recorded with its reason, shown inline on the Routines page; the
        // schedule moves on to the next time.
        const gate = await routineGate(tx, r.tenant_id, routine);
        if (gate) {
          await recordSkipped(tx, r.tenant_id, routine.id, gate.status, `Scheduled run skipped: ${gate.reason}`);
          await tx
            .update(routines)
            .set({ nextRunAt: nextRoutineTime(routine) })
            .where(and(eq(routines.tenantId, r.tenant_id), eq(routines.id, r.id)));
          return;
        }
        // First-week check-ins (checkins.ts): only by day, while the person is active, at most 8 a day, and only
        // with something to say; skipped quietly otherwise, switched off after the first week.
        let input = routine.instructions;
        if (isCheckin(routine)) {
          const g = await checkinGate(tx, r.tenant_id, routine);
          if ("skip" in g) {
            if (g.end) await endCheckins(tx, r.tenant_id, routine.id);
            else
              await tx
                .update(routines)
                .set({ nextRunAt: nextRoutineTime(routine) })
                .where(and(eq(routines.tenantId, r.tenant_id), eq(routines.id, r.id)));
            return;
          }
          input = g.input;
        }
        const run = await createRun(tx, r.tenant_id, {
          botId: routine.botId,
          trigger: "schedule",
          input,
          routineId: routine.id,
          roomId: routine.roomId,
        }).catch((e) => {
          tenantLogger(r.tenant_id).warn("routine could not start", { routine: r.id, error: (e as Error).message });
          return null;
        });
        // A check-in's reply carries its "Stop check-ins" link.
        if (run && isCheckin(routine))
          await tx
            .update(roomMessages)
            .set({ attachments: [{ type: "checkin", routineId: routine.id }] })
            .where(and(eq(roomMessages.tenantId, r.tenant_id), eq(roomMessages.runId, run.id)));
        await tx
          .update(routines)
          .set({ nextRunAt: nextRoutineTime(routine), lastRunId: run?.id ?? routine.lastRunId })
          .where(and(eq(routines.tenantId, r.tenant_id), eq(routines.id, r.id)));
      });
    }
    // Mailboxes, drives and pages are looked at outside the claim's transaction (network calls).
    for (const p of polls)
      await this.poll(p.tenantId, p.routine).catch((e) =>
        tenantLogger(p.tenantId).warn("trigger check failed", { routine: p.routine.id, error: (e as Error).message }),
      );
    // Secure forms: filled values older than 10 minutes are wiped; a form nobody filled tells its bot so.
    const forms = await this.o.db.execute<{ id: string; tenant_id: string; run_id: string | null }>(
      sql`select * from expire_form_requests()`,
    );
    for (const f of forms.rows)
      await withTenant(this.o.db, f.tenant_id, async (tx) => {
        await logActivity(tx, {
          tenantId: f.tenant_id,
          action: "form.expired",
          targetType: "form_request",
          targetId: f.id,
          detail: {},
        });
        if (f.run_id) await enqueueJob(tx, f.tenant_id, "resume", f.run_id);
      });
    const expired = await this.o.db.execute<{ id: string; tenant_id: string; run_id: string }>(
      sql`select * from expire_bot_approvals()`,
    );
    for (const a of expired.rows) {
      await settleEmailReplies(this.o.db, a.tenant_id, a.run_id, this.o.mailSender).catch(() => false);
      await withTenant(this.o.db, a.tenant_id, async (tx) => {
        const [run] = await tx
          .update(botRuns)
          .set({ status: "expired", finishedAt: new Date(), tokenHash: null })
          .where(
            and(eq(botRuns.tenantId, a.tenant_id), eq(botRuns.id, a.run_id), eq(botRuns.status, "waiting_approval")),
          )
          .returning();
        await logActivity(tx, {
          tenantId: a.tenant_id,
          action: "bot.approval.expire",
          targetType: "bot_approval",
          targetId: a.id,
          detail: { runId: a.run_id },
        });
        if (run?.roomId)
          await postRoomMessage(tx, a.tenant_id, {
            roomId: run.roomId,
            authorType: "system",
            authorName: "Approvals",
            body: "An approval expired after 24 hours; the action was not carried out.",
            runId: run.id,
            approvalId: a.id,
          });
      });
    }
  }
}
