import { loadConfig, tenantPrefix } from "@inferazo/core";
import { botSkills, bots, computerSessionSteps, computerSessions, computers, withTenant } from "@inferazo/db";
import { DEMO_HOME } from "@inferazo/desk/demo-tasks";
import {
  cleanEvents,
  describeEvent,
  draftPrompt,
  hostOf,
  parseDraft,
  parseSkillMd,
  renderSkillMd,
  type SkillDoc,
  SkillFormatError,
  skillTask,
  type TeachEvent,
} from "@inferazo/desk/playbooks";
import { type ChatResult, meteredChat } from "@inferazo/models";
import { and, asc, desc, eq, isNull, or } from "drizzle-orm";
import { PgSpendMeterFactory } from "./ask-deps";
import { cookieHosts, restoreSessions } from "./computer-logins";
import { computerBusy, ensureBotComputer, homeVolume, releaseSlot, runtimeLimits, takeSlot } from "./computer-runtime";
import {
  activity,
  browserAllow,
  browserDeny,
  egress,
  egressDesk,
  grantComputer,
  loadSession,
  reapOrphans,
  running,
  saas,
  sessionBotRow,
  sessionLimits,
  setSession,
  startSession,
} from "./computer-sessions";
import { getComputerSettings, siteOpenable, sitePolicyOf } from "./computer-settings";
import { viewLink } from "./computers";
import { ADMIN_ROLES, type TenantContext } from "./context";
import { deskRunner } from "./desk";
import { homeCapFor } from "./entitlements";
import { assertRunsHere } from "./features";
import { HttpError } from "./http";
import { resolveModel } from "./models";
import { db, files } from "./services";
import { transcribeUpload } from "./speech-to-text";
import { assertTrialActive, getSettings } from "./tenants";

/**
 * Skills and site playbooks for agent computers (docs/computers.md, "Teach a task" and "Site playbooks").
 *
 * Teach a task: an admin opens the bot's computer in teach mode; the desktop starts with the person in control
 * (the live screen is interactive for them) and deskctl records what they click and type (teach_start; values typed
 * into password fields are never recorded). The steps show live beside the screen; the person may explain the task
 * in words, typed or spoken (our speech-to-text). Finish stops the recorder and the desktop (the screen recording is
 * kept like any session's), and the model writes a draft SKILL.md from the steps and the words. The person reviews
 * and edits it and saves it as a skill of that bot. Run follows it with the normal loop and approvals; a screen that
 * does not match makes the bot stop and ask.
 *
 * Stored in bot_skills as SKILL.md text (the open Agent Skills format), so a skills loader reads the same files.
 */

const isAdmin = (ctx: TenantContext) => (ADMIN_ROLES as readonly string[]).includes(ctx.role);
function requireAdmin(ctx: TenantContext) {
  if (!isAdmin(ctx)) throw new HttpError(403, "Only workspace admins can do this", "forbidden");
}
type SkillRow = typeof botSkills.$inferSelect;

export const DEMO_HOST = new URL(DEMO_HOME).hostname;

// ---------------------------------------------------------------------------------------------------------------
// The model (drafts)

async function chatOnce(tenantId: string, messages: { role: "system" | "user"; content: string }[]) {
  const settings = await withTenant(db(), tenantId, (tx) => getSettings(tx, tenantId));
  const resolved = await withTenant(db(), tenantId, (tx) => resolveModel(tx, tenantId, settings, "computers"));
  const model = saas() ? (process.env.COMPUTERS_MODEL ?? loadConfig().openrouter.defaultModel) : resolved.model;
  const req = {
    model,
    messages,
    maxTokens: 1500,
    temperature: 0.2,
    noThinking: true,
  };
  const r: ChatResult = resolved.metered
    ? await meteredChat(
        {
          provider: resolved.provider,
          meter: PgSpendMeterFactory(),
          tenantId,
          pricing: resolved.pricing,
          fallbackReserveUsd: 0.01,
        },
        req,
      )
    : await resolved.provider.chat(req);
  return { text: r.text, costUsd: r.usage.costUsd ?? 0, model };
}

// ---------------------------------------------------------------------------------------------------------------
// Sites a skill may use

/** Sites this workspace's computers may open (computer-settings.ts openableBy): the demo portal, then the policy. */
async function allowedSites(tenantId: string): Promise<(domain: string) => boolean> {
  return siteOpenable(tenantId);
}

// ---------------------------------------------------------------------------------------------------------------
// Teach a task

/** In-flight teach polls, so two at once never record the same step twice. */
const g = globalThis as unknown as { __izTeachLock?: Map<string, Promise<unknown>> };
const locks = () => {
  g.__izTeachLock ??= new Map();
  return g.__izTeachLock;
};
async function serial<T>(id: string, f: () => Promise<T>): Promise<T> {
  const prev = locks().get(id) ?? Promise.resolve();
  const p = prev.then(f, f);
  locks().set(
    id,
    p.catch(() => {}),
  );
  return p;
}

export async function startTeach(ctx: TenantContext, b: { botId?: unknown; startUrl?: unknown; title?: unknown }) {
  requireAdmin(ctx);
  assertRunsHere("computers");
  const settings = await withTenant(db(), ctx.tenantId, (tx) => getSettings(tx, ctx.tenantId));
  assertTrialActive(settings);
  const botId = typeof b.botId === "string" && b.botId ? b.botId : undefined;
  const title = String(b.title ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  let startUrl = String(b.startUrl ?? "").trim() || DEMO_HOME;
  if (!/^https?:\/\/[^\s]{1,500}$/.test(startUrl)) throw new HttpError(400, "Start from a web address (http or https)");
  const openable = await allowedSites(ctx.tenantId);
  if (!openable(hostOf(startUrl)))
    throw new HttpError(
      400,
      `${hostOf(startUrl)} is not a site the computer may open (internal and private sites are not, nor blocked ones)`,
      "site_not_allowed",
    );
  startUrl = startUrl.slice(0, 500);

  await reapOrphans(ctx.tenantId);
  // Teaching happens on the bot's own computer (its home and, on an install, its sign-ins), one task at a time there,
  // and takes a server slot like a task.
  const botRow = await sessionBotRow(ctx, botId);
  const { computer, connector } = await ensureBotComputer(ctx, botRow.id);
  const bot = await grantComputer(ctx, botRow, connector.handle, connector.id);
  if (await computerBusy(ctx.tenantId, computer.id))
    throw new HttpError(409, "The computer is busy with another task: stop it first", "busy");
  await takeSlot(ctx.tenantId, computer.id);
  const id = crypto.randomUUID();
  const lim = sessionLimits();
  const seconds = Math.max(lim.seconds, Number(process.env.TEACH_SESSION_SECONDS ?? 900));
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx.insert(computerSessions).values({
      id,
      tenantId: ctx.tenantId,
      computerId: computer.id,
      botId: bot.id,
      task: `Teach ${bot.name}: ${title || "a task"}`,
      status: "starting",
      mode: "teach",
      startedBy: ctx.userId,
      deadline: new Date(Date.now() + seconds * 1000),
      teach: { title, startUrl, narration: "" },
    }),
  );
  await activity(ctx.tenantId, { id: ctx.userId, email: ctx.email }, "computer.teach_start", id, {
    bot: bot.name,
    title: title.slice(0, 120),
    site: hostOf(startUrl),
  });

  let containerId: string | null = null;
  try {
    const [pc] = await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .select()
        .from(computers)
        .where(and(eq(computers.tenantId, ctx.tenantId), eq(computers.id, computer.id))),
    );
    if (pc?.containerId)
      await deskRunner()
        .stop(pc.containerId)
        .catch(() => {});
    const cs = await getComputerSettings(ctx.tenantId);
    const sites = sitePolicyOf(cs);
    const home = homeVolume(ctx.tenantId, computer.id);
    await deskRunner().ensureHome(ctx.tenantId, home, await homeCapFor(ctx.tenantId, runtimeLimits().homeCapBytes));
    const started = await deskRunner().start({
      tenantId: ctx.tenantId,
      computerId: computer.id,
      name: computer.name,
      // Blank until the egress proxy knows this desktop; the start page opens once it does (below).
      homeUrl: "about:blank",
      allow: sites.open ? undefined : browserAllow(cs.allow),
      deny: browserDeny(sites.deny),
      home: { volume: home, profile: !saas() },
      record: true,
      maxSeconds: seconds + 60,
    });
    containerId = started.containerId;
    if (started.ip) {
      await egress("PUT", "/__desk", egressDesk(started.ip, cs, await cookieHosts(ctx.tenantId, bot.id))).catch(
        () => null,
      );
      // A person has the mouse and keyboard the whole time: on an install they may sign in themselves.
      if (!saas()) await egress("PATCH", "/__desk", { ip: started.ip, person: true }).catch(() => null);
    }
    if (startUrl && startUrl !== "about:blank")
      await (await deskRunner().session(containerId))
        .call("open_url", { url: startUrl })
        .catch((e) => ctx.log.warn("start page not opened", { target_id: id, error: (e as Error).message }));
    if (!saas())
      await restoreSessions(ctx.tenantId, bot, containerId, startUrl).catch((e) =>
        ctx.log.warn("saved logins not restored", { target_id: id, error: (e as Error).message }),
      );
    await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .update(computers)
        .set({
          status: "running",
          containerId,
          botId: bot.id,
          doing: `Being taught: ${title || "a task"}`,
          updatedAt: new Date(),
        })
        .where(and(eq(computers.tenantId, ctx.tenantId), eq(computers.id, computer.id))),
    );
    await (await deskRunner().session(containerId)).call("teach_start", {});
    await setSession(ctx.tenantId, id, { status: "teaching", containerId, deskIp: started.ip });
    releaseSlot(ctx.tenantId, computer.id);
  } catch (e) {
    releaseSlot(ctx.tenantId, computer.id);
    if (containerId)
      await deskRunner()
        .stop(containerId)
        .catch(() => {});
    await setSession(ctx.tenantId, id, {
      status: "failed",
      error: (e as Error).message.slice(0, 300),
      finishedAt: new Date(),
    });
    throw new HttpError(502, `The computer could not start: ${(e as Error).message.slice(0, 200)}`);
  }
  // Watches the deadline and Stop while the person teaches; Finish (finishTeach) ends it otherwise.
  const watch = (async () => {
    for (;;) {
      await new Promise((r) => setTimeout(r, 1000));
      const s = await loadSession(ctx.tenantId, id);
      if (s?.status !== "teaching") {
        if (s?.status === "stopping") await endTeachDesk(ctx, id, "stopped");
        return;
      }
      if (s.deadline && Date.now() > s.deadline.getTime()) {
        await pollTeach(ctx.tenantId, id).catch(() => {});
        await endTeachDesk(ctx, id, "timeout");
        return;
      }
    }
  })()
    .catch((e) => ctx.log.error("teach session failed", { target_id: id, error: (e as Error).message }))
    .finally(() => running().delete(id));
  running().set(id, watch);
  return { id, ...(await viewLink(ctx, computer.id, true)) };
}

/** New steps from deskctl's recorder into the session's step list. Returns how many were added. */
async function pollTeach(tenantId: string, id: string, stop = false): Promise<number> {
  return serial(id, async () => {
    const s = await loadSession(tenantId, id);
    if (!s?.containerId) return 0;
    const since = s.steps;
    const r = await (await deskRunner().session(s.containerId)).call(stop ? "teach_stop" : "teach_events", { since });
    const all = (r.meta?.events as unknown[]) ?? [];
    // teach_stop answers every step; teach_events only the new ones.
    const fresh = cleanEvents(stop ? all.slice(since) : all);
    if (!fresh.length) return 0;
    await withTenant(db(), tenantId, async (tx) => {
      let n = since;
      for (const e of fresh) {
        n++;
        const { thumb, ...rest } = e;
        await tx.insert(computerSessionSteps).values({
          id: crypto.randomUUID(),
          tenantId,
          sessionId: id,
          n,
          kind: "teach",
          tool: e.type,
          args: rest as unknown as Record<string, unknown>,
          summary: describeEvent(e).slice(0, 500),
          url: e.url ?? null,
          thumb: thumb ?? null,
        });
      }
      await tx
        .update(computerSessions)
        .set({ steps: n })
        .where(and(eq(computerSessions.tenantId, tenantId), eq(computerSessions.id, id)));
    });
    return fresh.length;
  });
}

async function teachSession(ctx: TenantContext, id: string) {
  const s = await loadSession(ctx.tenantId, id);
  if (s?.mode !== "teach") throw new HttpError(404, "Not found");
  return s;
}

async function teachEvents(tenantId: string, id: string): Promise<TeachEvent[]> {
  const rows = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(computerSessionSteps)
      .where(and(eq(computerSessionSteps.tenantId, tenantId), eq(computerSessionSteps.sessionId, id)))
      .orderBy(asc(computerSessionSteps.n)),
  );
  return rows.filter((r) => r.kind === "teach").map((r) => r.args as unknown as TeachEvent);
}

export async function teachDetail(ctx: TenantContext, id: string) {
  const s = await teachSession(ctx, id);
  if (s.status === "teaching") await pollTeach(ctx.tenantId, id).catch(() => 0);
  const steps = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(computerSessionSteps)
      .where(and(eq(computerSessionSteps.tenantId, ctx.tenantId), eq(computerSessionSteps.sessionId, id)))
      .orderBy(asc(computerSessionSteps.n)),
  );
  const t = (s.teach ?? {}) as Record<string, unknown>;
  return {
    id: s.id,
    status: s.status,
    botId: s.botId,
    title: (t.title as string) ?? "",
    startUrl: (t.startUrl as string) ?? null,
    narration: (t.narration as string) ?? "",
    draft: (t.draft as string) ?? null,
    draftNote: (t.draftNote as string) ?? null,
    skillId: (t.skillId as string) ?? null,
    steps: steps.map((x) => ({ n: x.n, summary: x.summary, url: x.url, thumb: x.thumb, at: x.createdAt })),
    recording: s.recordingKey ? `/api/computer-sessions/${s.id}/recording` : null,
    error: s.error,
    secondsLeft:
      s.deadline && s.status === "teaching" ? Math.max(0, Math.round((s.deadline.getTime() - Date.now()) / 1000)) : 0,
  };
}

/** The recording saved, the desktop removed, the computer marked stopped. */
async function endTeachDesk(ctx: TenantContext, id: string, status: string) {
  const s = await loadSession(ctx.tenantId, id);
  if (!s) return;
  if (s.containerId) {
    try {
      const mp4 = await deskRunner().recording(s.containerId);
      if (mp4) {
        const key = `${tenantPrefix(ctx.tenantId)}/computers/${id}/recording.mp4`;
        await files().put(ctx.tenantId, key, mp4);
        await setSession(ctx.tenantId, id, { recordingKey: key, recordingBytes: mp4.length });
      }
    } catch (e) {
      ctx.log.warn("teach recording not saved", { target_id: id, error: (e as Error).message });
    }
    await deskRunner()
      .stop(s.containerId)
      .catch(() => {});
  }
  if (s.deskIp) await egress("DELETE", "/__desk", { ip: s.deskIp }).catch(() => null);
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .update(computers)
      .set({ status: "stopped", containerId: null, doing: null, updatedAt: new Date() })
      .where(and(eq(computers.tenantId, ctx.tenantId), eq(computers.id, s.computerId))),
  );
  if (status !== "drafting") await setSession(ctx.tenantId, id, { status, finishedAt: new Date() });
}

/** Finish: stop recording, remove the desktop, have the model write the draft skill. */
export async function finishTeach(ctx: TenantContext, id: string, b: { narration?: unknown; title?: unknown }) {
  requireAdmin(ctx);
  const s = await teachSession(ctx, id);
  if (s.status !== "teaching") throw new HttpError(409, "This teaching session has ended");
  const t = (s.teach ?? {}) as Record<string, unknown>;
  const narration = String(b.narration ?? t.narration ?? "").slice(0, 8000);
  const title = String(b.title ?? t.title ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  await setSession(ctx.tenantId, id, { status: "drafting", teach: { ...t, narration, title } });
  await pollTeach(ctx.tenantId, id, true).catch((e) =>
    ctx.log.warn("teach steps not read", { target_id: id, error: (e as Error).message }),
  );
  await endTeachDesk(ctx, id, "drafting");
  const events = cleanEvents(await teachEvents(ctx.tenantId, id), false);
  const [bot] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select({ name: bots.name })
      .from(bots)
      .where(and(eq(bots.tenantId, ctx.tenantId), eq(bots.id, s.botId))),
  );
  let doc: SkillDoc;
  let note: string | null = null;
  let cost = 0;
  let model = "";
  if (!events.length) {
    await setSession(ctx.tenantId, id, {
      status: "failed",
      error: "Nothing was recorded: no clicks or typing on the computer.",
      finishedAt: new Date(),
    });
    throw new HttpError(422, "Nothing was recorded: no clicks or typing on the computer", "nothing_recorded");
  }
  try {
    const r = await chatOnce(ctx.tenantId, draftPrompt(events, narration, bot?.name ?? "the bot"));
    cost = r.costUsd;
    model = r.model;
    doc = parseDraft(r.text, events, title || undefined);
  } catch (e) {
    note = `The model could not write the draft (${(e as Error).message.slice(0, 120)}): this one lists the recorded steps as they were.`;
    doc = parseDraft("", events, title || undefined);
  }
  if (title) {
    doc.title = title;
    doc.body = doc.body.replace(/^# .*$/m, `# ${title}`);
  }
  const draft = renderSkillMd(doc);
  await setSession(ctx.tenantId, id, {
    status: "done",
    teach: { ...t, narration, title, draft, draftNote: note },
    costUsd: cost,
    model,
    answer: `Draft skill "${doc.title}" written from ${events.length} recorded steps.`,
    finishedAt: new Date(),
  });
  await activity(
    ctx.tenantId,
    { id: ctx.userId, email: ctx.email },
    "computer.teach_finish",
    id,
    { steps: events.length, narration: narration.length > 0, title: doc.title.slice(0, 120) },
    { model, costUsd: cost },
  );
  return teachDetail(ctx, id);
}

/** Spoken narration: transcribed by our speech-to-text and added to the session's words (audio never stored). */
export async function teachNarration(ctx: TenantContext, id: string, file: unknown) {
  requireAdmin(ctx);
  const s = await teachSession(ctx, id);
  if (!["teaching", "drafting"].includes(s.status)) throw new HttpError(409, "This teaching session has ended");
  const r = await transcribeUpload(ctx, file, {
    action: "computer.teach_narration",
    targetType: "computer_session",
    targetId: id,
  });
  const text = String((r as { text?: string }).text ?? "").trim();
  const t = (s.teach ?? {}) as Record<string, unknown>;
  const narration = [String(t.narration ?? ""), text].filter(Boolean).join("\n").slice(0, 8000);
  await setSession(ctx.tenantId, id, { teach: { ...t, narration } });
  return { text, narration };
}

/** Typed narration, saved as the person writes (so it survives a reload). */
export async function saveNarration(ctx: TenantContext, id: string, narration: unknown) {
  requireAdmin(ctx);
  const s = await teachSession(ctx, id);
  const t = (s.teach ?? {}) as Record<string, unknown>;
  await setSession(ctx.tenantId, id, { teach: { ...t, narration: String(narration ?? "").slice(0, 8000) } });
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------------------------
// Skills: list, save, edit, remove, run

function view(r: SkillRow, botNames: Map<string, string>) {
  return {
    id: r.id,
    botId: r.botId,
    botName: r.botId ? (botNames.get(r.botId) ?? null) : null,
    name: r.name,
    title: r.title,
    description: r.description,
    kind: r.kind,
    domains: r.domains,
    startUrl: r.startUrl,
    allowed: r.allowed,
    status: r.status,
    source: r.source,
    packId: r.packId,
    sessionId: r.sessionId,
    hasCheck: (() => {
      try {
        return parseSkillMd(r.skillMd).check.length > 0;
      } catch {
        return false;
      }
    })(),
    inputs: (() => {
      try {
        return parseSkillMd(r.skillMd).inputs;
      } catch {
        return [];
      }
    })(),
    lastVerifiedAt: r.lastVerifiedAt,
    lastCheckAt: r.lastCheckAt,
    lastCheck: r.lastCheck,
    nextCheckAt: r.nextCheckAt,
    updatedAt: r.updatedAt,
  };
}

async function botNameMap(tenantId: string) {
  const rows = await withTenant(db(), tenantId, (tx) =>
    tx.select({ id: bots.id, name: bots.name }).from(bots).where(eq(bots.tenantId, tenantId)),
  );
  return new Map(rows.map((b) => [b.id, b.name]));
}

export async function listSkills(ctx: TenantContext, q: { botId?: string | null } = {}) {
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(botSkills)
      .where(
        and(
          eq(botSkills.tenantId, ctx.tenantId),
          q.botId ? or(eq(botSkills.botId, q.botId), isNull(botSkills.botId)) : undefined,
        ),
      )
      .orderBy(desc(botSkills.updatedAt)),
  );
  const names = await botNameMap(ctx.tenantId);
  return { admin: isAdmin(ctx), skills: rows.map((r) => view(r, names)) };
}

async function skillRow(tenantId: string, id: string): Promise<SkillRow> {
  const [r] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(botSkills)
      .where(and(eq(botSkills.tenantId, tenantId), eq(botSkills.id, id))),
  );
  if (!r) throw new HttpError(404, "Not found");
  return r;
}

export async function getSkill(ctx: TenantContext, id: string) {
  const r = await skillRow(ctx.tenantId, id);
  return { ...view(r, await botNameMap(ctx.tenantId)), skillMd: r.skillMd };
}

function parseOr400(md: unknown): SkillDoc {
  if (typeof md !== "string" || !md.trim()) throw new HttpError(400, "Write the skill (SKILL.md)");
  if (md.length > 40_000) throw new HttpError(400, "A skill is at most 40,000 characters");
  try {
    return parseSkillMd(md);
  } catch (e) {
    if (e instanceof SkillFormatError) throw new HttpError(400, e.message, "bad_skill");
    throw e;
  }
}

async function checkSites(tenantId: string, d: SkillDoc) {
  const openable = await allowedSites(tenantId);
  const off = d.domains.filter((x) => !openable(x));
  if (off.length)
    throw new HttpError(
      400,
      `Not on the list of sites the computer may open: ${off.join(", ")}. Add ${off.length > 1 ? "them" : "it"} in Settings → Bot's computer first.`,
      "site_not_allowed",
    );
}

/**
 * Save a skill: from a Teach a task draft (sessionId), or written by an admin. A person cannot mark a playbook
 * verified by writing it: status comes from the check (a new or changed playbook starts as a draft, its check runs).
 */
export async function saveSkill(ctx: TenantContext, b: { skillMd?: unknown; botId?: unknown; sessionId?: unknown }) {
  requireAdmin(ctx);
  const d = parseOr400(b.skillMd);
  await checkSites(ctx.tenantId, d);
  let botId = typeof b.botId === "string" && b.botId ? b.botId : null;
  const sessionId = typeof b.sessionId === "string" && b.sessionId ? b.sessionId : null;
  if (sessionId) {
    const s = await teachSession(ctx, sessionId);
    botId ??= s.botId;
  }
  if (botId) {
    const names = await botNameMap(ctx.tenantId);
    if (!names.has(botId)) throw new HttpError(404, "Bot not found");
  }
  const id = crypto.randomUUID();
  const doc: SkillDoc = { ...d, status: "draft", lastVerified: null };
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx.insert(botSkills).values({
      id,
      tenantId: ctx.tenantId,
      botId,
      name: doc.name,
      title: doc.title,
      description: doc.description,
      kind: doc.kind,
      domains: doc.domains,
      startUrl: doc.startUrl,
      skillMd: renderSkillMd(doc),
      allowed: doc.allowed,
      status: "draft",
      source: sessionId ? "teach" : "admin",
      sessionId,
      nextCheckAt: doc.kind === "playbook" && doc.check.length ? new Date() : null,
      createdBy: ctx.userId,
    }),
  );
  if (sessionId) {
    const s = await loadSession(ctx.tenantId, sessionId);
    await setSession(ctx.tenantId, sessionId, { teach: { ...((s?.teach ?? {}) as object), skillId: id } });
  }
  await activity(ctx.tenantId, { id: ctx.userId, email: ctx.email }, "skill.save", id, {
    name: doc.name,
    kind: doc.kind,
    ...(sessionId ? { from: "teach" } : {}),
    sites: doc.domains,
  });
  return getSkill(ctx, id);
}

export async function updateSkill(ctx: TenantContext, id: string, b: { skillMd?: unknown; botId?: unknown }) {
  requireAdmin(ctx);
  const r = await skillRow(ctx.tenantId, id);
  const d = parseOr400(b.skillMd ?? r.skillMd);
  await checkSites(ctx.tenantId, d);
  const before = parseSkillMd(r.skillMd);
  // Changing the steps, sites or check of a verified playbook makes it a draft again until its check passes.
  const same =
    JSON.stringify([before.body, before.domains, before.check, before.startUrl]) ===
    JSON.stringify([d.body, d.domains, d.check, d.startUrl]);
  const status = same ? (r.status as SkillDoc["status"]) : "draft";
  const doc: SkillDoc = {
    ...d,
    status,
    lastVerified: status === "verified" ? (r.lastVerifiedAt?.toISOString().slice(0, 10) ?? null) : null,
  };
  const botId = b.botId === undefined ? r.botId : typeof b.botId === "string" && b.botId ? b.botId : null;
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .update(botSkills)
      .set({
        botId,
        name: doc.name,
        title: doc.title,
        description: doc.description,
        kind: doc.kind,
        domains: doc.domains,
        startUrl: doc.startUrl,
        skillMd: renderSkillMd(doc),
        allowed: doc.allowed,
        status,
        ...(same ? {} : { lastVerifiedAt: null }),
        nextCheckAt: doc.kind === "playbook" && doc.check.length ? (same ? r.nextCheckAt : new Date()) : null,
        updatedAt: new Date(),
      })
      .where(and(eq(botSkills.tenantId, ctx.tenantId), eq(botSkills.id, id))),
  );
  await activity(ctx.tenantId, { id: ctx.userId, email: ctx.email }, "skill.update", id, {
    name: doc.name,
    ...(same ? {} : { changed: "steps" }),
  });
  return getSkill(ctx, id);
}

export async function deleteSkill(ctx: TenantContext, id: string) {
  requireAdmin(ctx);
  const r = await skillRow(ctx.tenantId, id);
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx.delete(botSkills).where(and(eq(botSkills.tenantId, ctx.tenantId), eq(botSkills.id, id))),
  );
  await activity(ctx.tenantId, { id: ctx.userId, email: ctx.email }, "skill.delete", id, { name: r.name });
  return { ok: true };
}

/** Run: the bot follows the skill on its computer (normal loop, approvals; a mismatch makes it stop and ask). */
export async function runSkill(ctx: TenantContext, id: string, b: { inputs?: unknown; botId?: unknown }) {
  requireAdmin(ctx);
  const r = await skillRow(ctx.tenantId, id);
  const d = parseSkillMd(r.skillMd);
  await checkSites(ctx.tenantId, d);
  const raw = (b.inputs && typeof b.inputs === "object" ? b.inputs : {}) as Record<string, unknown>;
  const values: Record<string, string> = {};
  for (const i of d.inputs) {
    const v = String(raw[i.name] ?? "").trim();
    if (v) values[i.name] = v.slice(0, 300);
  }
  const missing = d.inputs.filter((i) => !values[i.name]).map((i) => i.description || i.name);
  if (missing.length) throw new HttpError(400, `Fill in: ${missing.join(", ")}`, "missing_inputs");
  const botId = r.botId ?? (typeof b.botId === "string" && b.botId ? b.botId : undefined);
  const started = await startSession(
    ctx,
    { task: skillTask(d, values), botId },
    { skillId: r.id, skillValues: values, skillRun: true },
  );
  await activity(ctx.tenantId, { id: ctx.userId, email: ctx.email }, "skill.run", r.id, {
    name: r.name,
    session: started.id,
  });
  return started;
}

/** For a session: the skill it follows, and the playbooks the bot may use (its own and the workspace's). */
export async function skillsForSession(tenantId: string, botId: string, skillId: string | null) {
  const rows = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(botSkills)
      .where(and(eq(botSkills.tenantId, tenantId), or(eq(botSkills.botId, botId), isNull(botSkills.botId)))),
  );
  let skill: (Pick<SkillDoc, "title" | "body" | "allowed" | "status"> & { startUrl: string | null }) | null = null;
  const playbooks: Pick<SkillDoc, "title" | "body" | "allowed" | "status" | "domains">[] = [];
  for (const r of rows) {
    let d: SkillDoc;
    try {
      d = parseSkillMd(r.skillMd);
    } catch {
      continue;
    }
    const status = r.status as SkillDoc["status"];
    if (r.id === skillId) skill = { title: d.title, body: d.body, allowed: d.allowed, status, startUrl: d.startUrl };
    else if (r.kind === "playbook")
      playbooks.push({ title: d.title, body: d.body, allowed: d.allowed, status, domains: d.domains });
  }
  // A workspace skill run for a bot that is not its own (runSkill picked this bot): still the same tenant's skill.
  if (skillId && !skill) {
    const [other] = await withTenant(db(), tenantId, (tx) =>
      tx
        .select()
        .from(botSkills)
        .where(and(eq(botSkills.tenantId, tenantId), eq(botSkills.id, skillId))),
    );
    if (other) {
      const d = parseSkillMd(other.skillMd);
      skill = {
        title: d.title,
        body: d.body,
        allowed: d.allowed,
        status: other.status as SkillDoc["status"],
        startUrl: d.startUrl,
      };
    }
  }
  // Verified and draft playbooks guide the bot; Broken ones make it ask a person (packages/desk/src/agent.ts).
  return { skill, playbooks };
}
