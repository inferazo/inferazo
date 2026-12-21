import {
  cleanDelivery,
  cleanTriggerConfig,
  DEFAULT_BOT_SCOPES,
  describeOnce,
  describeSchedule,
  describeTrigger,
  FILE_KINDS,
  getBot,
  isValidTimeZone,
  MAIL_KINDS,
  modelOptions,
  newHookSecrets,
  nextRoutineTime,
  normaliseBot,
  onceToInstant,
  POLLED_TRIGGERS,
  parseCron,
  type ScheduleSpec,
  siteAllowList,
  specToCron,
  TRIGGER_KINDS,
  TriggerInputError,
} from "@inferazo/bots/web";
import { loadConfig } from "@inferazo/core";
import {
  bots,
  checkReportRecipients,
  connectors,
  logActivity,
  packInstalls,
  REPORT_MAX_RECIPIENTS,
  rooms,
  routines,
  type Tx,
  tenantSettings,
} from "@inferazo/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { packById } from "../packs";
import { PAGES } from "../pages";
import { availability, NEED_KINDS, type RoutineNeed, templateById } from "../routine-templates";
import { roomForUser } from "./bots";
import type { TenantContext } from "./context";
import { sealFor, unsealFor } from "./features";
import { HttpError } from "./http";

export const TRIGGERS = TRIGGER_KINDS;

export interface RoutineInput {
  botId?: string;
  name?: string;
  trigger?: string;
  cron?: string | null;
  /** A one-off routine's instant (kept on PATCH when no new schedule is given). */
  runAt?: Date | string | null;
  /** Plain-language schedule from the editor; wins over `cron` when given. */
  schedule?: ScheduleSpec | null;
  /** IANA zone the schedule is in (the editor's browser zone). */
  timezone?: string | null;
  instructions?: string;
  room?: string | null;
  maxMinutes?: number;
  maxToolCalls?: number;
  nightOnly?: boolean;
  enabled?: boolean;
  /** The trigger's settings (filters, mailbox, folder, page); see cleanTriggerConfig. */
  config?: Record<string, unknown> | null;
  /** room | email_draft | none */
  deliver?: string | null;
  /** Scheduled report: each run's reply also becomes the newest version of a report page... */
  reportPage?: boolean;
  /** ...emailed to these workspace members / allowed outside addresses. */
  reportEmailTo?: string[] | null;
  /** This routine's own model (a model option id allowed for bots); null = the bot's model. */
  model?: string | null;
}

/** Mailboxes and drives a trigger may watch: the tenant's connected connectors of those kinds. */
export async function watchableConnectors(tx: Tx, tenantId: string) {
  const rows = await tx
    .select({ id: connectors.id, name: connectors.name, kind: connectors.kind, status: connectors.status })
    .from(connectors)
    .where(and(eq(connectors.tenantId, tenantId), inArray(connectors.kind, [...MAIL_KINDS, ...FILE_KINDS])));
  return rows.map((r) => ({ ...r, use: MAIL_KINDS.includes(r.kind) ? ("mail" as const) : ("files" as const) }));
}

async function checkConnector(tx: Tx, tenantId: string, id: unknown, use: "mail" | "files") {
  const c = (await watchableConnectors(tx, tenantId)).find((x) => x.id === id && x.use === use);
  if (!c)
    throw new HttpError(
      400,
      use === "mail"
        ? "Pick a connected mailbox (add one under Connectors first)"
        : "Pick a connected drive or folder (add one under Connectors first)",
    );
  if (c.status !== "ready") throw new HttpError(400, `${c.name} is not connected yet`);
  return c;
}

/** Validate a routine; shared by POST and PATCH. */
export async function cleanRoutine(tx: Tx, ctx: TenantContext, i: RoutineInput) {
  const name = (i.name ?? "").trim();
  if (!name || name.length > 80) throw new HttpError(400, "Give the routine a name (up to 80 characters)");
  const instructions = (i.instructions ?? "").trim();
  if (!instructions || instructions.length > 4000) throw new HttpError(400, "Say what the bot should do (up to 4000)");
  const trigger = i.trigger ?? "schedule";
  if (!(TRIGGERS as readonly string[]).includes(trigger)) throw new HttpError(400, "Unknown trigger");
  let cron: string | null = null;
  let runAt: Date | null = null;
  const timezone = (i.timezone ?? "UTC").trim() || "UTC";
  if (!isValidTimeZone(timezone)) throw new HttpError(400, `Unknown time zone ${timezone}`);
  if (trigger === "schedule") {
    try {
      if (i.schedule?.kind === "once") runAt = onceToInstant(i.schedule, timezone);
      else if (i.schedule) cron = specToCron(i.schedule);
      else if (!i.cron && i.runAt) runAt = new Date(i.runAt);
      else cron = (i.cron ?? "").trim();
      if (cron !== null) parseCron(cron);
      if (runAt && Number.isNaN(runAt.getTime())) throw new Error("Bad date");
    } catch (e) {
      throw new HttpError(400, `Schedule: ${(e as Error).message}`);
    }
  }
  if (!i.botId || !(await getBot(tx, ctx.tenantId, i.botId))) throw new HttpError(400, "Pick a bot");
  let config: Record<string, unknown>;
  let deliver: string;
  try {
    const allow = trigger === "watch.url" ? await siteAllowList(tx, ctx.tenantId, loadConfig().mode) : [];
    config = cleanTriggerConfig(trigger, i.config, { allow });
    deliver = cleanDelivery(trigger, i.deliver);
  } catch (e) {
    if (e instanceof TriggerInputError) throw new HttpError(400, e.message);
    throw e;
  }
  if (trigger === "email.new") await checkConnector(tx, ctx.tenantId, config.connectorId, "mail");
  if (trigger === "watch.folder") await checkConnector(tx, ctx.tenantId, config.connectorId, "files");
  const roomId = i.room ? (await roomForUser(tx, ctx, i.room)).id : null;
  const reportPage = !!i.reportPage;
  let reportEmailTo: string[] = [];
  if (reportPage && Array.isArray(i.reportEmailTo) && i.reportEmailTo.length > 0) {
    if (i.reportEmailTo.length > REPORT_MAX_RECIPIENTS)
      throw new HttpError(400, `Up to ${REPORT_MAX_RECIPIENTS} addresses`);
    const to = await checkReportRecipients(tx, ctx.tenantId, i.reportEmailTo.map(String));
    if (to.refused.length > 0)
      throw new HttpError(
        400,
        `Not in this workspace and not on the allowed outside addresses (Settings): ${to.refused.join(", ")}`,
        "report_recipient",
      );
    reportEmailTo = [...to.members, ...to.outside];
  }
  const model = typeof i.model === "string" && i.model.trim() ? i.model.trim() : null;
  if (model && !(await modelOptions(tx, loadConfig(), ctx.tenantId, "bots")).some((o) => o.id === model))
    throw new HttpError(
      400,
      "That model is not allowed for bots. Pick another, or the bot's own.",
      "model_not_allowed",
    );
  const clamp = (v: unknown, lo: number, hi: number, d: number) =>
    Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Math.round(Number(v)))) : d;
  const r = {
    botId: i.botId,
    name,
    trigger,
    cron,
    runAt,
    timezone,
    instructions,
    roomId,
    maxMinutes: clamp(i.maxMinutes, 1, 60, 10),
    maxToolCalls: clamp(i.maxToolCalls, 1, 200, 40),
    nightOnly: trigger === "schedule" && !!i.nightOnly,
    enabled: i.enabled ?? true,
    config,
    deliver,
    reportPage,
    reportEmailTo,
    model,
  };
  // A mailbox, drive or page is first looked at right away (to note what is already there; that never fires).
  const polled = (POLLED_TRIGGERS as readonly string[]).includes(trigger);
  return { ...r, nextRunAt: polled ? (r.enabled ? new Date() : null) : nextRoutineTime(r) };
}

/** The list's plain-language schedule: "Weekdays at 10:00 (Africa/Nairobi)", or the event that starts it. */
export function routineWhen(r: {
  trigger: string;
  cron: string | null;
  timezone: string;
  nightOnly: boolean;
  runAt?: Date | string | null;
  config?: Record<string, unknown> | null;
  connectorName?: string;
}): string {
  if (r.trigger !== "schedule") return describeTrigger(r.trigger, r.config ?? {}, r.connectorName);
  if (!r.cron && r.runAt) return describeOnce(new Date(r.runAt), r.timezone);
  const s = describeSchedule(r.cron, r.timezone);
  return r.nightOnly ? `${s}, night hours only (20:00-06:00)` : s;
}

/** "Finished": a one-off routine whose moment has passed and that has nothing left to run. */
export function routineFinished(r: { cron: string | null; runAt: Date | string | null; nextRunAt: Date | null }) {
  return !r.cron && !!r.runAt && !r.nextRunAt && new Date(r.runAt).getTime() <= Date.now();
}

/**
 * The workspace's zone, for telling bots the time on manual and chat-room runs: taken from the first routine an
 * admin saves (the zone the editor's browser is in). Never overwrites one already set.
 */
export async function adoptWorkspaceTimeZone(tx: Tx, tenantId: string, timezone: string) {
  if (!isValidTimeZone(timezone)) return;
  await tx
    .update(tenantSettings)
    .set({ timezone })
    .where(and(eq(tenantSettings.tenantId, tenantId), isNull(tenantSettings.timezone)));
}

/** The address a webhook trigger is called at. */
export function hookUrl(token: string): string {
  return `${loadConfig().appUrl.replace(/\/+$/, "")}/api/hooks/${token}`;
}

/** A routine as the browser may see it: never the hook's token hash, its sealed secret or the poll state. */
export function publicRoutine<
  T extends { hookTokenHash?: string | null; hookSecretEnc?: string | null; state?: unknown },
>(r: T) {
  const { hookTokenHash, hookSecretEnc, state: _state, ...rest } = r;
  return { ...rest, hookReady: !!hookTokenHash, signed: !!hookSecretEnc };
}

/**
 * What a save does to a webhook's address and signing secret. A new webhook gets an address (and a secret when
 * signed); turning signing on adds a secret, off removes it; leaving webhook drops both; rotate makes new ones.
 * Returns the columns to set and what to show the admin once (the token itself is never stored).
 */
export function hookChanges(
  tenantId: string,
  routineId: string,
  cur: { trigger: string; hookTokenHash: string | null; hookSecretEnc: string | null } | null,
  next: { trigger: string; config: Record<string, unknown> },
  rotate = false,
): {
  set: { hookTokenHash?: string | null; hookSecretEnc?: string | null };
  reveal: { url?: string; signingSecret?: string } | null;
} {
  if (next.trigger !== "webhook") {
    return cur?.hookTokenHash || cur?.hookSecretEnc
      ? { set: { hookTokenHash: null, hookSecretEnc: null }, reveal: null }
      : { set: {}, reveal: null };
  }
  const signed = next.config.hmac === true;
  const set: { hookTokenHash?: string | null; hookSecretEnc?: string | null } = {};
  const reveal: { url?: string; signingSecret?: string } = {};
  const fresh = newHookSecrets(signed);
  if (rotate || !cur?.hookTokenHash || cur.trigger !== "webhook") {
    set.hookTokenHash = fresh.tokenHash;
    reveal.url = hookUrl(fresh.token);
  }
  if (signed && (rotate || !cur?.hookSecretEnc || cur.trigger !== "webhook")) {
    set.hookSecretEnc = sealFor(tenantId, `routine-hook:${routineId}`, fresh.signingSecret);
    reveal.signingSecret = fresh.signingSecret!;
  }
  if (!signed && cur?.hookSecretEnc) set.hookSecretEnc = null;
  return { set, reveal: reveal.url || reveal.signingSecret ? reveal : null };
}

export function hookSigningSecret(tenantId: string, routineId: string, enc: string): string {
  return unsealFor<string>(tenantId, `routine-hook:${routineId}`, enc);
}

/**
 * The times a scheduled routine runs between `from` and `to` (the Calendar view), at most `max`. Event triggers
 * (email, file, page, webhook) have no times and return none.
 */
export function upcomingRuns(
  r: {
    trigger: string;
    cron: string | null;
    nightOnly: boolean;
    timezone?: string | null;
    runAt?: Date | null;
  },
  from: Date,
  to: Date,
  max = 200,
): { times: Date[]; more: boolean } {
  const times: Date[] = [];
  let t = new Date(from.getTime() - 1);
  for (;;) {
    const n = nextRoutineTime({ ...r, enabled: true }, t);
    if (!n || n.getTime() > to.getTime()) return { times, more: false };
    if (times.length >= max) return { times, more: true };
    times.push(n);
    t = n;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Template gallery

/** What the gallery needs to know about the workspace: ready connector kinds, packs switched on, Create present. */
export async function templateEnv(tx: Tx, tenantId: string) {
  const ready = await tx
    .select({ id: connectors.id, kind: connectors.kind, handle: connectors.handle, name: connectors.name })
    .from(connectors)
    .where(and(eq(connectors.tenantId, tenantId), eq(connectors.status, "ready")));
  const packs = (
    await tx.select({ id: packInstalls.packId }).from(packInstalls).where(eq(packInstalls.tenantId, tenantId))
  ).map((p) => p.id);
  const createReady = PAGES.some((p) => p.key === "create" && p.built);
  return { ready, kinds: [...new Set(ready.map((c) => c.kind))], packs, createReady };
}

/**
 * Use a gallery template: add its routine to an existing bot, or create the template's bot first (it may read the
 * workspace documents and the connected accounts the template needs; drafts where the template drafts). The routine
 * is always created PAUSED: a person reads it and switches it on.
 */
export async function useTemplate(
  tx: Tx,
  ctx: TenantContext,
  templateId: string,
  input: { botId?: string | null; answers?: Record<string, string>; timezone?: string | null },
) {
  const t = templateById(templateId);
  if (!t) throw new HttpError(404, "No such template");
  const env = await templateEnv(tx, ctx.tenantId);
  const av = availability(t, { ...env, packName: (id) => packById(id)?.name ?? id });
  if (!av.ok) throw new HttpError(409, av.reason ?? "This template cannot be used yet", "template_unavailable");
  const config: Record<string, unknown> = { ...(t.config ?? {}) };
  for (const q of t.ask ?? []) {
    const v = (input.answers?.[q.key] ?? "").trim();
    if (!v) throw new HttpError(400, `${q.label}: please fill it in`);
    config[q.key] = v;
  }
  const pick = (need: RoutineNeed) => env.ready.find((c) => NEED_KINDS[need]?.includes(c.kind));
  if (t.trigger === "email.new") config.connectorId = pick("mail")!.id;
  if (t.trigger === "watch.folder") config.connectorId = pick("files")!.id;

  let botId = input.botId ?? null;
  let createdBot: { id: string; name: string } | null = null;
  if (!botId) {
    const scopes: Record<string, "read" | "read_write"> = { ...DEFAULT_BOT_SCOPES };
    const drafts = t.mode === "reads and drafts only";
    for (const need of t.needs)
      for (const c of env.ready.filter((x) => NEED_KINDS[need]?.includes(x.kind)))
        scopes[c.handle] = drafts && need === "mail" ? "read_write" : "read";
    const taken = new Set(
      (await tx.select({ name: bots.name }).from(bots).where(eq(bots.tenantId, ctx.tenantId))).map((b) => b.name),
    );
    let name = t.bot.name;
    for (let i = 2; taken.has(name); i++) name = `${t.bot.name} ${i}`;
    const b = normaliseBot({ name, instructions: t.bot.instructions, scopes });
    const [row] = await tx
      .insert(bots)
      .values({ id: crypto.randomUUID(), tenantId: ctx.tenantId, createdBy: ctx.userId, ...b } as any)
      .returning();
    botId = row!.id;
    createdBot = { id: row!.id, name: row!.name };
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "bot.create",
      targetType: "bot",
      targetId: row!.id,
      detail: { name: b.name, scopes: b.scopes, fromTemplate: t.id },
    });
  }
  const r = await cleanRoutine(tx, ctx, {
    botId,
    name: t.title,
    trigger: t.trigger,
    schedule: t.schedule ?? null,
    timezone: input.timezone ?? "UTC",
    instructions: t.instructions,
    config,
    deliver: t.deliver === "room" ? "none" : t.deliver,
    enabled: false,
  });
  // Delivered to the workspace's general room when the template says "room" (the editor can change it).
  if (t.deliver === "room") {
    const general = await tx
      .select({ id: rooms.id })
      .from(rooms)
      .where(and(eq(rooms.tenantId, ctx.tenantId), eq(rooms.slug, "general")));
    if (general[0]) {
      r.deliver = "room";
      r.roomId = general[0].id;
    }
  }
  const id = crypto.randomUUID();
  const [row] = await tx
    .insert(routines)
    .values({ id, tenantId: ctx.tenantId, createdBy: ctx.userId, templateId: t.id, ...r })
    .returning();
  if (input.timezone) await adoptWorkspaceTimeZone(tx, ctx.tenantId, r.timezone);
  await logActivity(tx, {
    tenantId: ctx.tenantId,
    actorId: ctx.userId,
    actorEmail: ctx.email,
    action: "routine.from_template",
    targetType: "routine",
    targetId: id,
    detail: { name: t.title, template: t.id, botId, newBot: !!createdBot, enabled: false },
  });
  return { routine: publicRoutine(row!), bot: createdBot };
}
