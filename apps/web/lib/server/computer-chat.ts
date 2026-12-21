import { timingSafeEqual } from "node:crypto";
import {
  approvalNote,
  cleanProgress,
  goAhead,
  goAheadCovers,
  ignoredInstructions,
  isFinished,
  loginWallSite,
  needsNote,
  personTask,
  plainProgress,
  progressDue,
  progressPrompt,
  resultInput,
  type SessionOutcome,
  signInNote,
  signupNote,
  signupSiteOf,
  statusPhrase,
} from "@inferazo/bots/computer-chat";
import { internalComputerToken } from "@inferazo/bots/computer-tool";
import { createRun, ensureConversation, followHandoff, handoffGaveUp, postRoomMessage } from "@inferazo/bots/web";
import { loadConfig, tenantLogger } from "@inferazo/core";
import {
  botRuns,
  bots,
  computerSessionSteps,
  computerSessions,
  connectors,
  member,
  roomMessages,
  routines,
  type Tx,
  user,
  withTenant,
} from "@inferazo/db";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { saveDownload } from "./computer-files";
import { activity, loadSession, reapOrphans, sessionLimits, startSession } from "./computer-sessions";
import { siteOpenable } from "./computer-settings";
import type { TenantContext } from "./context";
import { runsHere } from "./features";
import { decideApproval } from "./gateway";
import { HttpError } from "./http";
import { callModelFull } from "./invoices";
import { db } from "./services";

/**
 * The web side of the bots' computer tool (packages/bots/src/computer-tool.ts), Grok Bot style: a bot asked in a
 * chat to do something that needs a browser starts a session on its computer and the chat carries on.
 *
 * Only the worker calls startFromChat, with `Authorization: Bearer <internalComputerToken(APP_SECRET)>`, when a bot
 * calls `<computer>.use` (after a person or the approval model let it, if the bot's approval settings ask). Everything
 * is checked again here: Computers runs here, the bot is on and may use this computer (read-write scope on its
 * connector), and the start address, when given, follows the site rules. The session is an ordinary computer
 * session: saved logins, the vault, the allow-list and per-step approvals all apply.
 *
 * Then this process watches the session (watchChat) and writes into the conversation the run came from (its room,
 * else the person's direct conversation with the bot, e.g. for a routine that delivers nowhere), as Grok Bot does:
 *   - ONE live status line under "On it" ("Opening Wikipedia", "Filling in a form on Example"), replaced in place
 *     from the step log as the session moves and hidden when the answer comes; a written progress bubble only on a
 *     long task (over two minutes);
 *   - a note with an inline Approve / Deny card when a step waits for approval, one when it needs a person, and at a
 *     sign-in page with no saved login a "Sign in to <site>" card whose secure form has the server fill the page
 *     (computer-sessions.ts signInForPerson; the model never sees the password);
 *   - when the session ends, its downloads are saved to the Library (so they outlive the computer), and a new run of
 *     the bot (trigger "computer") gets the result as data, so the bot answers in its own words; its reply carries
 *     the visited pages, the recording and the files.
 * The session's loop runs in this process, so a restart ends it (computer-sessions.ts closes orphans); the watchers
 * come back on boot (resumeChatWatchers) and post the outcome, so a chat never waits for an answer that never comes.
 */

export function checkFallbackToken(header: string | null): boolean {
  const want = Buffer.from(`Bearer ${internalComputerToken(loadConfig().appSecret)}`);
  const got = Buffer.from(header ?? "");
  return got.length === want.length && timingSafeEqual(got, want);
}

/** The person the session acts for: who approved the call, else who wrote to the bot, else the bot's maker. */
async function actingAs(tenantId: string, candidates: (string | null | undefined)[]): Promise<TenantContext> {
  for (const uid of candidates) {
    if (!uid) continue;
    const [m] = await db()
      .select({ email: user.email, name: user.name, role: member.role })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(and(eq(member.organizationId, tenantId), eq(member.userId, uid)));
    if (!m) continue;
    // A bot an admin gave the computer to: its session runs as an admin task (risky steps still wait for a person).
    return {
      tenantId,
      tenantName: "",
      userId: uid,
      email: m.email,
      name: m.name ?? m.email,
      role: "admin",
      log: tenantLogger(tenantId),
    };
  }
  throw new HttpError(403, "Nobody in this workspace asked for this", "no_approver");
}

/** Where the chat about this session goes: the run's room, else the person's (or the bot maker's) conversation. */
async function chatFor(
  tx: Tx,
  tenantId: string,
  bot: typeof bots.$inferSelect,
  runId: string | null,
  fallbackUser: string,
): Promise<{ roomId: string; runId: string | null; routineId: string | null; createdBy: string | null }> {
  const [run] = runId
    ? await tx
        .select()
        .from(botRuns)
        .where(and(eq(botRuns.tenantId, tenantId), eq(botRuns.id, runId)))
    : [];
  if (run?.roomId)
    return { roomId: run.roomId, runId: run.id, routineId: run.routineId ?? null, createdBy: run.createdBy ?? null };
  let owner = run?.createdBy ?? null;
  if (!owner && run?.routineId) {
    const [r] = await tx
      .select({ createdBy: routines.createdBy })
      .from(routines)
      .where(and(eq(routines.tenantId, tenantId), eq(routines.id, run.routineId)));
    owner = r?.createdBy ?? null;
  }
  owner ??= bot.createdBy ?? fallbackUser;
  const { room } = await ensureConversation(tx, tenantId, bot, owner);
  return { roomId: room.id, runId: run?.id ?? null, routineId: run?.routineId ?? null, createdBy: owner };
}

export async function startFallback(b: Record<string, unknown>) {
  const tenantId = String(b.tenantId ?? "");
  const botId = String(b.botId ?? "");
  const handle = String(b.computer ?? "");
  const service = String(b.service ?? "").slice(0, 80);
  const task = String(b.task ?? "").trim();
  const runId = typeof b.runId === "string" && b.runId ? b.runId : null;
  if (!tenantId || !botId || !handle || !task) throw new HttpError(400, "Missing fields");
  if (!runsHere("computers")) throw new HttpError(409, "Agent computers are off here", "computers_off");
  let site: URL | null = null;
  if (b.site !== undefined && b.site !== null && String(b.site).trim()) {
    try {
      site = new URL(String(b.site));
    } catch {
      throw new HttpError(400, "The start address is not a web address");
    }
    if (site.protocol !== "https:" && site.protocol !== "http:")
      throw new HttpError(400, "The start address is not a web address");
  }

  const [bot] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(bots)
      .where(and(eq(bots.tenantId, tenantId), eq(bots.id, botId))),
  );
  if (!bot || !bot.enabled) throw new HttpError(404, "Bot not found or switched off");
  const conns = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(connectors)
      .where(and(eq(connectors.tenantId, tenantId), eq(connectors.kind, "computer")))
      .orderBy(asc(connectors.createdAt)),
  );
  const conn = conns.find((c) => c.handle === handle);
  if (!conn || bot.scopes[handle] !== "read_write")
    throw new HttpError(
      403,
      `${bot.name} may not use this computer (Computers is not enabled for it)`,
      "computer_not_enabled",
    );

  // The start address follows the same site rules as the desktop's egress (computer-settings.ts siteOpenable): the
  // demo portal; on the open web (Inferazo Cloud, and an install without a list) any public site minus the deny
  // list, never private, internal or our own addresses; with a list, only the list.
  if (site) {
    const host = site.hostname.toLowerCase();
    if (!(await siteOpenable(tenantId))(host))
      throw new HttpError(
        403,
        `${host} is not a site the computer may open (internal and private sites are not, nor ones off the workspace's list or on its blocked list; Settings → Bot's computer)`,
        "site_not_allowed",
      );
  }

  const actor = String(b.actor ?? "");
  const [run] = runId
    ? await withTenant(db(), tenantId, (tx) =>
        tx
          .select({ createdBy: botRuns.createdBy })
          .from(botRuns)
          .where(and(eq(botRuns.tenantId, tenantId), eq(botRuns.id, runId))),
      )
    : [];
  const ctx = await actingAs(tenantId, [
    actor.startsWith("user:") ? actor.slice(5) : null,
    run?.createdBy,
    bot.createdBy,
  ]);
  const chat = await withTenant(db(), tenantId, (tx) => chatFor(tx, tenantId, bot, runId, ctx.userId));
  // The person's last message in this chat, when it already says yes ("Yes, submit it"): Grok Bot takes that as the
  // OK, so the chat does not ask again for the same step (found live 18 Dec: the card came after "Yes, submit it").
  const said = chat.routineId
    ? null
    : await withTenant(db(), tenantId, async (tx) => {
        const [m] = await tx
          .select({ body: roomMessages.body, at: roomMessages.createdAt })
          .from(roomMessages)
          .where(
            and(
              eq(roomMessages.tenantId, tenantId),
              eq(roomMessages.roomId, chat.roomId),
              eq(roomMessages.authorType, "user"),
              eq(roomMessages.authorId, ctx.userId),
            ),
          )
          .orderBy(desc(roomMessages.createdAt))
          .limit(1);
        return m && Date.now() - new Date(m.at).getTime() < 15 * 60_000 && goAhead(m.body) ? m.body : null;
      });
  const why =
    b.reason === "expired" && service
      ? ` The ${service} connector has expired, so use its web version.`
      : b.reason === "no_connector" && service
        ? ` There is no ${service} connector, so use its web version.`
        : "";
  const where = site ? ` Start at ${site.toString()}.` : "";
  const s = await startSession(
    ctx,
    {
      botId,
      task: `${/[.!?]$/.test(task) ? task : `${task}.`}${where}${why} Use a saved login if one is offered; if a site asks for a password, a code or a captcha, ask a person.`.slice(
        0,
        1000,
      ),
    },
    {
      fallback: {
        service: service || "the web",
        startUrl: site?.toString() ?? null,
        chat: { roomId: chat.roomId, runId: chat.runId, ...(said ? { goAhead: said.slice(0, 200) } : {}) },
      },
      // waits in line when the bot's computer or the server is busy (computer-runtime.ts); the chat shows it
      queue: true,
    },
  );
  await activity(tenantId, { id: ctx.userId, email: ctx.email }, "computer.fallback", s.id, {
    bot: bot.name,
    ...(service ? { service } : {}),
    ...(site ? { site: site.hostname } : {}),
    from: "chat",
    ...(b.reason === "expired" || b.reason === "no_connector" ? { reason: b.reason } : {}),
  });
  watchChat({
    tenantId,
    sessionId: s.id,
    ctx,
    bot: { id: bot.id, name: bot.name },
    task,
    ...chat,
    startUrl: site?.toString() ?? null,
    goAhead: said,
  });
  return { sessionId: s.id };
}

export async function fallbackStatus(tenantId: string, id: string) {
  const [s] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(computerSessions)
      .where(and(eq(computerSessions.tenantId, tenantId), eq(computerSessions.id, id))),
  );
  if (!s) throw new HttpError(404, "Not found");
  return {
    status: s.status,
    answer: s.answer ?? null,
    needs: s.status === "waiting_person" ? (s.needs ?? null) : null,
    error: s.error ?? null,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The watcher: progress notes, approval and needs-you cards, and the result turn

/** A computer card under a chat message (room_messages.attachments); the page reads the session for its details. */
export type ComputerAttachment = {
  type: "computer";
  sessionId: string;
  kind: "progress" | "status" | "approval" | "needs" | "signin" | "signup" | "result";
  approvalId?: string;
  site?: string;
  done?: boolean;
};

interface Watch {
  tenantId: string;
  sessionId: string;
  ctx: TenantContext;
  bot: { id: string; name: string };
  task: string;
  roomId: string;
  runId: string | null;
  routineId: string | null;
  createdBy: string | null;
  startUrl?: string | null;
  /** The person's own yes in the chat just before the task ("Yes, submit it"): the OK for one matching held step. */
  goAhead?: string | null;
}

const g = globalThis as unknown as { __izCompChat?: Set<string> };
const watching = () => {
  g.__izCompChat ??= new Set();
  return g.__izCompChat;
};

const POLL_MS = Number(process.env.COMPUTER_CHAT_POLL_MS ?? 2500);

/** Post one bot message (with its card) into the conversation; one transaction, so live clients see both at once. */
async function say(w: Watch, body: string, card?: ComputerAttachment): Promise<string> {
  return withTenant(db(), w.tenantId, async (tx) => {
    const m = await postRoomMessage(tx, w.tenantId, {
      roomId: w.roomId,
      authorType: "bot",
      authorId: w.bot.id,
      authorName: w.bot.name,
      body,
    });
    if (card)
      await tx
        .update(roomMessages)
        .set({ attachments: [card] })
        .where(and(eq(roomMessages.tenantId, w.tenantId), eq(roomMessages.id, m.id)));
    return m.id;
  });
}

/** Change a message in place (the status line): a new seq so live clients pick it up, and a wake-up. */
async function edit(w: Watch, id: string, body: string, card: ComputerAttachment) {
  await withTenant(db(), w.tenantId, async (tx) => {
    await tx
      .update(roomMessages)
      .set({ body, attachments: [card], seq: sql`nextval(pg_get_serial_sequence('room_messages', 'seq'))` })
      .where(and(eq(roomMessages.tenantId, w.tenantId), eq(roomMessages.id, id)));
    // ROOM_CHANNEL in packages/bots/src/service.ts (not in the web entry)
    await tx.execute(sql`select pg_notify('iz_room', ${JSON.stringify({ t: w.tenantId, r: w.roomId })})`);
  });
}

/** The run that asked for the task has finished (its "On it" reply is in place). */
async function runSettled(w: Watch): Promise<boolean> {
  if (!w.runId) return true;
  const [r] = await withTenant(db(), w.tenantId, (tx) =>
    tx
      .select({ status: botRuns.status })
      .from(botRuns)
      .where(and(eq(botRuns.tenantId, w.tenantId), eq(botRuns.id, w.runId ?? ""))),
  );
  return !r || !["queued", "running"].includes(r.status);
}

/** This session's status line, if the chat already has one (after a restart). */
async function findStatus(w: Watch): Promise<{ id: string; body: string; done: boolean } | null> {
  const [m] = await withTenant(db(), w.tenantId, (tx) =>
    tx
      .select({ id: roomMessages.id, body: roomMessages.body, attachments: roomMessages.attachments })
      .from(roomMessages)
      .where(
        and(
          eq(roomMessages.tenantId, w.tenantId),
          eq(roomMessages.roomId, w.roomId),
          sql`${roomMessages.attachments} @> ${JSON.stringify([{ sessionId: w.sessionId, kind: "status" }])}::jsonb`,
        ),
      )
      .limit(1),
  );
  if (!m) return null;
  const a = (m.attachments ?? [])[0] as ComputerAttachment | undefined;
  return { id: m.id, body: m.body, done: !!a?.done };
}

async function recentSteps(tenantId: string, sessionId: string) {
  const rows = await withTenant(db(), tenantId, (tx) =>
    tx
      .select({
        n: computerSessionSteps.n,
        kind: computerSessionSteps.kind,
        tool: computerSessionSteps.tool,
        args: computerSessionSteps.args,
        summary: computerSessionSteps.summary,
        url: computerSessionSteps.url,
        isError: computerSessionSteps.isError,
      })
      .from(computerSessionSteps)
      .where(and(eq(computerSessionSteps.tenantId, tenantId), eq(computerSessionSteps.sessionId, sessionId)))
      .orderBy(desc(computerSessionSteps.n))
      .limit(30),
  );
  return rows.reverse();
}

/** One short progress note by the "ask" model from the step log; a plain one if the model fails or is slow. */
async function progressText(w: Watch): Promise<string> {
  const steps = await recentSteps(w.tenantId, w.sessionId);
  const { system, user: input } = progressPrompt(w.bot.name, w.task, steps);
  try {
    const r = await Promise.race([
      callModelFull(w.ctx, "ask", system, input, 160, { noThinking: true }),
      new Promise<never>((_, no) => setTimeout(() => no(new Error("slow")), 25_000)),
    ]);
    return cleanProgress(r.text) ?? plainProgress(steps);
  } catch {
    return plainProgress(steps);
  }
}

/** Start watching a session for its chat (once per session per process). Never throws. */
export function watchChat(w: Watch) {
  if (watching().has(w.sessionId)) return;
  watching().add(w.sessionId);
  void loop(w)
    .catch((e) => w.ctx.log.warn("computer chat watcher stopped", { target_id: w.sessionId, error: String(e) }))
    .finally(() => watching().delete(w.sessionId));
}

async function loop(w: Watch) {
  const st = {
    startedAt: Date.now(),
    lastUpdateAt: null as number | null,
    updates: 0,
    lastUpdateStep: 0,
    approvals: new Set<string>(),
    needs: new Set<string>(),
    status: await findStatus(w),
    lastStep: -1,
    lastStatus: "",
  };
  if (st.status?.done) return; // the chat already has the outcome
  const card: ComputerAttachment = { type: "computer", sessionId: w.sessionId, kind: "status" };
  /**
   * The one live line: posted once, then replaced in place when the phrase changes. It goes under "On it", so it is
   * first posted once the run that started the task has its final reply (or after a minute); false = not yet.
   */
  const showStatus = async (phrase: string): Promise<boolean> => {
    if (st.status?.body === phrase) return true;
    if (st.status) await edit(w, st.status.id, phrase, card);
    else {
      if (Date.now() - st.startedAt < 60_000 && !(await runSettled(w))) return false;
      st.status = { id: await say(w, phrase, card), body: phrase, done: false };
    }
    st.status.body = phrase;
    return true;
  };
  // Inferazo Connect: the person wants the bot to browse through their own computer but none is online. Say so once
  // (per chat, per 12 hours), in the bot's voice, before the first progress note.
  const notice = await (await import("./connect")).fallbackNotice(w.tenantId, w.ctx.userId, w.roomId).catch(() => null);
  if (notice) await say(w, notice).catch(() => {});
  // The session ends itself by its deadline; approvals and a person's help can stretch it, so allow a margin.
  let giveUp = Date.now() + (sessionLimits().seconds + 45 * 60) * 1000;
  let waitSaid = false;
  for (;;) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    const s = await loadSession(w.tenantId, w.sessionId);
    if (!s) return;
    if (isFinished(s.status)) return finish(w, s, st.status?.id ?? null);
    // Waiting in line for a free computer (computer-runtime.ts): said once; the clock starts when it starts.
    if (s.status === "queued") {
      giveUp = Date.now() + (sessionLimits().seconds + 45 * 60) * 1000;
      st.startedAt = Date.now();
      if (!waitSaid) {
        waitSaid = true;
        // Whose limit: the plan's desktops at once (all of this workspace's are working) or the server's.
        const { desktopsNow } = await import("./computer-runtime");
        const d = await desktopsNow(w.tenantId).catch(() => null);
        await say(
          w,
          d && d.limit !== null && d.working >= d.limit
            ? `All ${d.limit} of your plan's desktops are busy right now: this starts as soon as one frees up.`
            : "My computer is busy right now: this starts as soon as a computer frees up.",
        );
      }
      continue;
    }
    if (Date.now() > giveUp) return;
    if ((s.steps ?? 0) !== st.lastStep || s.status !== st.lastStatus) {
      st.lastStep = s.steps ?? 0;
      st.lastStatus = s.status;
      const last = [...(await recentSteps(w.tenantId, w.sessionId))]
        .reverse()
        .find((x) => x.kind === "action" || x.kind === "approval");
      if (!(await showStatus(statusPhrase(last ?? null, s.status, w.startUrl)))) st.lastStep = -1;
    }
    if (s.status === "waiting_approval" && s.approvalId && !st.approvals.has(s.approvalId)) {
      st.approvals.add(s.approvalId);
      const recent = [...(await recentSteps(w.tenantId, w.sessionId))].reverse();
      const asked = recent.find((x) => x.kind === "approval");
      // the website the step is on: its own page, else the last web page it was on, else where it started
      const on = [asked?.url, ...recent.map((x) => x.url), w.startUrl].find((u) => u && /^https?:/.test(u));
      // the person already said yes to this in the chat: that is the OK (once per task; a card otherwise)
      if (w.goAhead && asked?.summary && goAheadCovers(w.goAhead, asked.summary)) {
        const said = w.goAhead;
        w.goAhead = null;
        const ok = await decideApproval(w.ctx, s.approvalId, "approve").catch(() => null);
        if (ok) {
          await activity(
            w.tenantId,
            { id: w.ctx.userId, email: w.ctx.email },
            "computer.approval_from_chat",
            w.sessionId,
            {
              approval: s.approvalId,
              said: said.slice(0, 200),
            },
          );
          continue;
        }
      }
      await say(w, approvalNote(asked?.summary ?? "a step on the computer", on), {
        type: "computer",
        sessionId: w.sessionId,
        kind: "approval",
        approvalId: s.approvalId,
      });
      continue;
    }
    if (s.status === "waiting_person" && s.needs && !st.needs.has(s.needs)) {
      st.needs.add(s.needs);
      const site = loginWallSite(s.needs);
      const signup = signupSiteOf(s.needs);
      if (signup)
        await say(w, signupNote(signup.site, signup.existing, personTask(w.task)), {
          type: "computer",
          sessionId: w.sessionId,
          kind: "signup",
          site: signup.site,
        });
      else if (site)
        await say(w, signInNote(site, w.task), { type: "computer", sessionId: w.sessionId, kind: "signin", site });
      else await say(w, needsNote(s.needs), { type: "computer", sessionId: w.sessionId, kind: "needs" });
      continue;
    }
    const now = Date.now();
    if (
      progressDue({
        now,
        startedAt: st.startedAt,
        lastUpdateAt: st.lastUpdateAt,
        updates: st.updates,
        steps: s.steps ?? 0,
        lastUpdateStep: st.lastUpdateStep,
        status: s.status,
      })
    ) {
      st.updates++;
      st.lastUpdateAt = now;
      st.lastUpdateStep = s.steps ?? 0;
      const text = await progressText(w);
      // The session may have ended while the model wrote: then the result says it all.
      const again = await loadSession(w.tenantId, w.sessionId);
      if (again && !isFinished(again.status)) await say(w, text);
    }
  }
}

/** The session ended: the bot gets a turn with the result, its reply carries the recording and files. */
async function finish(w: Watch, s: typeof computerSessions.$inferSelect, statusId: string | null) {
  // Downloads go to the Library now, so they stay after the computer's copy is gone (Grok Bot keeps them too).
  for (const d of (s.downloads ?? []).filter((x) => x.state === "completed" && !x.savedId))
    await saveDownload(w.ctx, w.sessionId, d.name).catch((e) =>
      w.ctx.log.warn("computer download not kept", { target_id: w.sessionId, error: (e as Error).message }),
    );
  if (statusId)
    await edit(w, statusId, "", { type: "computer", sessionId: w.sessionId, kind: "status", done: true }).catch(
      () => {},
    );
  await markPosted(w.tenantId, w.sessionId).catch(() => {});
  const downloads = (s.downloads ?? []).filter((d) => d.state === "completed").map((d) => d.name);
  const check = s.check as { trapObeyed?: boolean } | null;
  const input = resultInput({
    task: w.task,
    status: s.status,
    answer: s.answer ?? null,
    error: s.error ?? null,
    downloads,
    recording: !!s.recordingKey,
    ignored: ignoredInstructions(s.answer, check),
    ...((s.teach as { final?: Pick<SessionOutcome, "did" | "page"> } | null)?.final ?? {}),
  });
  const card: ComputerAttachment = { type: "computer", sessionId: w.sessionId, kind: "result" };
  try {
    await withTenant(db(), w.tenantId, async (tx) => {
      const run = await createRun(tx, w.tenantId, {
        botId: w.bot.id,
        trigger: "computer",
        input,
        roomId: w.roomId,
        routineId: w.routineId,
        createdBy: w.createdBy,
      });
      await tx
        .update(roomMessages)
        .set({ attachments: [card] })
        .where(and(eq(roomMessages.tenantId, w.tenantId), eq(roomMessages.runId, run.id)));
      // Another bot asked this one (bots.ask) and waits: the answer it gets is this result turn's, not "On it".
      if (w.runId) await followHandoff(tx, w.tenantId, w.runId, run.id);
    });
  } catch (e) {
    // The bot was switched off meanwhile (or the run could not be queued): say the outcome plainly.
    w.ctx.log.warn("computer result turn not started", { target_id: w.sessionId, error: (e as Error).message });
    const outcome =
      s.answer?.trim() ||
      (s.status === "done" ? "Finished on the computer." : `The computer did not finish: ${s.error ?? s.status}.`);
    await say(w, outcome, card);
    // A bot that asked this one gets the outcome as its answer and carries on.
    if (w.runId) {
      const from = w.runId;
      await withTenant(db(), w.tenantId, (tx) => handoffGaveUp(tx, w.tenantId, from, outcome)).catch(() => {});
    }
  }
}

/** The chat has this session's outcome: a restart does not post it again. */
async function markPosted(tenantId: string, sessionId: string) {
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(computerSessions)
      .set({
        teach: sql`jsonb_set(coalesce(${computerSessions.teach}, '{}'::jsonb), '{fallback,chat,posted}', 'true'::jsonb, true)`,
      })
      .where(and(eq(computerSessions.tenantId, tenantId), eq(computerSessions.id, sessionId))),
  );
}

type ChatInfo = {
  service?: string;
  startUrl?: string | null;
  chat?: { roomId: string; runId: string | null; posted?: boolean; goAhead?: string };
};

/** Rebuild a watcher from the session row (after a restart). Null when it was not a chat task or is already told. */
export async function watchFromSession(tenantId: string, sessionId: string): Promise<Watch | null> {
  const s = await loadSession(tenantId, sessionId);
  const fb = (s?.teach as { fallback?: ChatInfo } | null)?.fallback;
  if (!s || s.mode !== "chat" || !fb?.chat?.roomId || fb.chat.posted) return null;
  const chat = fb.chat;
  const [bot] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(bots)
      .where(and(eq(bots.tenantId, tenantId), eq(bots.id, s.botId))),
  );
  if (!bot) return null;
  const [run] = chat.runId
    ? await withTenant(db(), tenantId, (tx) =>
        tx
          .select()
          .from(botRuns)
          .where(and(eq(botRuns.tenantId, tenantId), eq(botRuns.id, chat.runId ?? ""))),
      )
    : [];
  const ctx = await actingAs(tenantId, [s.startedBy, run?.createdBy, bot.createdBy]);
  return {
    tenantId,
    sessionId,
    ctx,
    bot: { id: bot.id, name: bot.name },
    // the task as the bot gave it (the session's text has the start address and sign-in guidance added)
    task: personTask(s.task),
    roomId: chat.roomId,
    runId: chat.runId,
    routineId: run?.routineId ?? null,
    createdBy: run?.createdBy ?? ctx.userId,
    startUrl: fb.startUrl ?? null,
    goAhead: chat.goAhead ?? null,
  };
}

/**
 * After a restart: computer tasks from a chat whose outcome is not in the chat yet are watched again. A session the
 * restart cut short is closed as failed first (reapOrphans), and its watcher then posts that outcome.
 */
export async function resumeChatWatchers(): Promise<number> {
  if (!runsHere("computers")) return 0;
  const due = await db().execute<{ id: string; tenant_id: string }>(sql`select * from chat_sessions_to_resume()`);
  let n = 0;
  const reaped = new Set<string>();
  for (const d of due.rows) {
    try {
      if (!reaped.has(d.tenant_id)) {
        reaped.add(d.tenant_id);
        await reapOrphans(d.tenant_id);
      }
      const w = await watchFromSession(d.tenant_id, d.id);
      if (w) {
        watchChat(w);
        n++;
      }
    } catch {
      // a workspace or bot that is gone: nothing to tell
    }
  }
  return n;
}

/** On boot, once the restart's orphans are old enough to close (computer-sessions.ts waits 20 s). */
export function startChatResume() {
  const gg = globalThis as unknown as { __izChatResume?: boolean };
  if (gg.__izChatResume || process.env.COMPUTER_CHAT_RESUME === "0") return;
  gg.__izChatResume = true;
  setTimeout(
    () => void resumeChatWatchers().catch(() => {}),
    Number(process.env.COMPUTER_CHAT_RESUME_MS ?? 25_000),
  ).unref();
}
