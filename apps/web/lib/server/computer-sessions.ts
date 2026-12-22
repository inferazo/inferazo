import { createHash, randomBytes } from "node:crypto";
import { visitedPages } from "@inferazo/bots/computer-chat";
import { loadConfig, tenantLogger, tenantPrefix } from "@inferazo/core";
import {
  bots,
  computerSessionSteps,
  computerSessions,
  computers,
  connectors,
  gatewayApprovals,
  gatewayPrincipals,
  gatewayScopes,
  logActivity,
  withTenant,
} from "@inferazo/db";
import {
  ApprovalNeeded,
  type LoopStep,
  type ModelMessage,
  runComputerTask,
  type SendTarget,
  type StepResult,
} from "@inferazo/desk/agent";
import { DEMO_HOME, DEMO_TASKS, type DemoEvent, demoTask, LOGIN_TASKS } from "@inferazo/desk/demo-tasks";
import {
  DESKTOP_TOOLS,
  GatewayError,
  LOCAL_TOOL,
  type Principal,
  SIGN_IN_TOOL,
  TERMINAL_TOOLS,
} from "@inferazo/gateway";
import { type ChatResult, chatWithFallback, chatWithUsage } from "@inferazo/models";
import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { PgSpendMeterFactory } from "./ask-deps";
import { syncBot } from "./bots";
import { FILES_HOLD_MINUTES, recordFiles } from "./computer-files";
import {
  allowed,
  cookieHosts,
  listLogins,
  loginsOn,
  normaliseSite,
  passwordSites,
  restoreSessions,
  savePersonalLogin,
  saveSessionFromDesk,
  saveVaultLogin,
} from "./computer-logins";
import {
  afterTask,
  claimSlotFor,
  computerBusy,
  desktopsNow,
  ensureBotComputer,
  homeOverCap,
  homeVolume,
  kickQueue,
  putToSleep,
  queuePosition,
  releaseSlot,
  runtimeLimits,
  slotMessage,
  takeSlot,
} from "./computer-runtime";
import {
  type ComputerSettings,
  getComputerSettings,
  saveComputerSettings,
  sessionBudgetBytes,
  sessionQuotaBytes,
  settingsLimits,
  sitePolicyOf,
} from "./computer-settings";
import { terminalLog, terminalOn } from "./computer-terminal";
import { createComputer, terminalSocketLink, viewLink } from "./computers";
import { ADMIN_ROLES, type TenantContext } from "./context";
import { type DeskFile, type DeskPolicy, deskRunner, deskVolumeName } from "./desk";
import { deskEgress, deskEgressConfigured } from "./desk-egress";
import { assertComputerTime, desktopLimit, homeCapFor } from "./entitlements";
import { assertRunsHere, runsHere } from "./features";
import { closeCodeForm, openCodeForm, sessionForm } from "./forms";
import { gw } from "./gateway";
import { HttpError } from "./http";
import { type ResolvedModel, resolveModelChain } from "./models";
import { checkSend, countSend } from "./send-limits";
import { db, files } from "./services";
import { skillsForSession } from "./skills";
import { assertTrialActive, getSettings } from "./tenants";
import { loadVaultSwitches } from "./vault-switches";

/**
 * A bot's computer tasks: the bot drives its own computer (computer-runtime.ts: one per bot, home kept between
 * tasks) for one task, while people watch the screen live, take control or stop it. One task at a time per bot
 * computer, a server-wide cap on desktops (COMPUTERS_MAX_RUNNING), and a queue for tasks started with
 * {queue: true}. Each task gets a fresh desktop from the current image on the computer's home volume; after it the
 * desktop stays Online for a short idle time, then goes Offline. Every step is a gateway call as the bot (scope,
 * approvals, activity log), the model is metered against the workspace's cap, the screen is recorded to the
 * workspace's storage, and a task on our demo sites is checked from what the demo site received.
 *
 * The loop runs in this server process (runComputerTask, packages/desk/src/agent.ts). A session whose loop is not
 * running here any more (the server restarted) is closed as failed and its desktop removed the next time anyone
 * lists sessions; a task from a chat then gets its outcome in the chat (computer-chat.ts resumeChatWatchers).
 */
export const ACTIVE = [
  /** Waiting for its bot computer or a free server slot (started with {queue: true}). */
  "queued",
  "starting",
  "running",
  "paused",
  "waiting_approval",
  "waiting_person",
  "stopping",
  "finishing",
  "teaching",
  "checking",
];
const HELPER_BOT = "Computer helper";
const HELPER_INSTRUCTIONS =
  "Uses its own computer for tasks people ask for in its chat, and for skill checks and teaching. Anything that sends, submits, books, deletes or signs in waits for a person.";

export { TRIAL_ALLOW } from "./computer-settings";

type Session = typeof computerSessions.$inferSelect;

const g = globalThis as unknown as { __izCompRuns?: Map<string, Promise<void>> };
export const running = () => {
  g.__izCompRuns ??= new Map();
  return g.__izCompRuns;
};

export const saas = () => loadConfig().mode === "saas";
const isAdmin = (ctx: TenantContext) => (ADMIN_ROLES as readonly string[]).includes(ctx.role);
function requireAdmin(ctx: TenantContext) {
  if (!isAdmin(ctx)) throw new HttpError(403, "Only workspace admins can do this", "forbidden");
}

/**
 * Time and step limits of a task (computer-runtime.ts runtimeLimits: saas 10 min / 60 steps, on-prem 30 min / 150
 * steps, why in its comment). Written tasks run in both modes since 18 Dec 2026 (the trial is the open web minus
 * private addresses); freeText stays in the answer for older pages.
 */
export function sessionLimits(env: Record<string, string | undefined> = process.env) {
  const r = runtimeLimits(env);
  return { seconds: r.seconds, maxSteps: r.maxSteps, freeText: true };
}

export async function activity(
  tenantId: string,
  actor: { id: string | null; email: string | null },
  action: string,
  targetId: string,
  detail: Record<string, unknown> = {},
  usage?: { model?: string; costUsd?: number },
) {
  await withTenant(db(), tenantId, (tx) =>
    logActivity(tx, {
      tenantId,
      actorId: actor.id,
      actorEmail: actor.email,
      action,
      targetType: "computer_session",
      targetId,
      detail,
      ...(usage?.model ? { model: usage.model } : {}),
      ...(usage?.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
    }),
  );
}

export async function setSession(tenantId: string, id: string, v: Partial<Session>) {
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(computerSessions)
      .set(v)
      .where(and(eq(computerSessions.tenantId, tenantId), eq(computerSessions.id, id))),
  );
}

export async function loadSession(tenantId: string, id: string): Promise<Session | null> {
  const [r] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(computerSessions)
      .where(and(eq(computerSessions.tenantId, tenantId), eq(computerSessions.id, id))),
  );
  return r ?? null;
}

/**
 * The workspace's first computer (made on first use) and its gateway connector: playbook checks still use it. Bot
 * tasks use the bot's own computer (computer-runtime.ts ensureBotComputer).
 */
export async function workspaceComputer(ctx: TenantContext) {
  const find = async () => {
    const [c] = await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .select()
        .from(computers)
        .where(eq(computers.tenantId, ctx.tenantId))
        .orderBy(asc(computers.createdAt))
        .limit(1),
    );
    return c ?? null;
  };
  let c = await find();
  if (!c) {
    await createComputer(ctx, "Workspace computer");
    c = await find();
  }
  if (!c) throw new HttpError(500, "Could not set up the computer");
  const conn = (
    await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .select()
        .from(connectors)
        .where(and(eq(connectors.tenantId, ctx.tenantId), eq(connectors.kind, "computer"))),
    )
  ).find((r) => r.config.computerId === c.id);
  if (!conn) throw new HttpError(409, "This computer has no gateway connector");
  return { computer: c, connector: conn };
}

/** The bot that drives the computer: the one chosen, or the workspace's "Computer helper" (made on first use). */
/**
 * The bot's gateway scope on the computer's connector: every desktop tool, no approval tools of its own
 * (confirmed_action is always held for a person by the gateway). syncBot writes the same row from the catalog;
 * this makes sure of it for the session, whatever else the bot may reach.
 */
async function deskScope(tenantId: string, bot: { id: string; name: string }, connectorId: string, userId: string) {
  await withTenant(db(), tenantId, async (tx) => {
    await tx
      .insert(gatewayPrincipals)
      .values({
        id: bot.id,
        tenantId,
        kind: "bot",
        name: bot.name,
        tokenHash: createHash("sha256").update(randomBytes(32)).digest("hex"),
        tokenHint: "managed by Bots",
        createdBy: userId,
      })
      .onConflictDoNothing();
    // the terminal tools only while the bot's Terminal switch is on (the gateway checks the switch again per call)
    const term = await terminalOn(tenantId, bot.id);
    const values = {
      access: "readwrite",
      // open_local_address: always offered; a person approves every call and the person's own list decides (connect.ts)
      tools: [
        ...DESKTOP_TOOLS,
        ...((await loginsOn(tenantId)) ? [SIGN_IN_TOOL] : []),
        ...(term ? TERMINAL_TOOLS : []),
        LOCAL_TOOL,
      ].map((t) => t.name),
      approvalTools: [] as string[],
      caps: {},
    };
    await tx
      .insert(gatewayScopes)
      .values({ id: crypto.randomUUID(), tenantId, connectorId, principal: `bot:${bot.id}`, ...values })
      .onConflictDoUpdate({
        target: [gatewayScopes.tenantId, gatewayScopes.connectorId, gatewayScopes.principal],
        set: { ...values, updatedAt: new Date() },
      });
  });
}

export async function sessionBot(ctx: TenantContext, handle: string, connectorId: string, botId?: string) {
  const bot = await sessionBotRow(ctx, botId);
  return grantComputer(ctx, bot, handle, connectorId);
}

/** The bot that drives the computer: the one chosen, or the workspace's "Computer helper" (made on first use). */
export async function sessionBotRow(ctx: TenantContext, botId?: string) {
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx.select().from(bots).where(eq(bots.tenantId, ctx.tenantId)),
  );
  let bot = botId ? rows.find((b) => b.id === botId) : rows.find((b) => b.name === HELPER_BOT);
  if (botId && !bot) throw new HttpError(404, "Bot not found");
  if (bot && !bot.enabled) throw new HttpError(409, `${bot.name} is switched off`);
  if (!bot) {
    const id = crypto.randomUUID();
    await withTenant(db(), ctx.tenantId, (tx) =>
      tx.insert(bots).values({
        id,
        tenantId: ctx.tenantId,
        name: HELPER_BOT,
        instructions: HELPER_INSTRUCTIONS,
        scopes: {},
        createdBy: ctx.userId,
      }),
    );
    bot = (await withTenant(db(), ctx.tenantId, (tx) => tx.select().from(bots).where(eq(bots.id, id))))[0];
    if (!bot) throw new HttpError(500, "Could not set up the bot");
    await activity(ctx.tenantId, { id: ctx.userId, email: ctx.email }, "bot.create", id, {
      name: HELPER_BOT,
      why: "computers",
    });
  }
  return bot;
}

/** Give the bot its computer for a task (read and act; confirmed steps still wait for a person). */
export async function grantComputer(
  ctx: TenantContext,
  b: typeof bots.$inferSelect,
  handle: string,
  connectorId: string,
) {
  let bot = b;
  if (bot.scopes[handle] !== "read_write") {
    const scopes = { ...bot.scopes, [handle]: "read_write" as const };
    const botId = bot.id;
    await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .update(bots)
        .set({ scopes, updatedAt: new Date() })
        .where(and(eq(bots.tenantId, ctx.tenantId), eq(bots.id, botId))),
    );
    bot = { ...bot, scopes };
  }
  await syncBot(ctx.tenantId, bot, ctx.userId);
  await deskScope(ctx.tenantId, bot, connectorId, ctx.userId);
  return bot;
}

/** Settings → the bot's panel → "Give it a computer": its own computer and its scope on it (admins). */
export async function giveBotItsComputer(ctx: TenantContext, botId: string): Promise<void> {
  requireAdmin(ctx);
  assertRunsHere("computers");
  const bot = await sessionBotRow(ctx, botId);
  const { connector } = await ensureBotComputer(ctx, bot.id);
  await grantComputer(ctx, bot, connector.handle, connector.id);
}

/** Allow-list for the session's desktop: the admin's list (both modes; the trial starts with TRIAL_ALLOW). */
export async function allowList(tenantId: string): Promise<string[]> {
  return (await getComputerSettings(tenantId)).allow;
}

/** PUT /api/computers/allow: the site list only (the settings route takes the rest). No length limit. */
export async function saveAllowList(ctx: TenantContext, raw: unknown) {
  requireAdmin(ctx);
  const s = await saveComputerSettings(ctx, { allow: raw ?? [] });
  return { allow: s.allow };
}

/** Chromium's own allow-list holds at most 1,000 patterns: a longer list is left to the egress proxy alone. */
const BROWSER_ALLOW_MAX = 400;

export function browserAllow(allow: string[]): string[] | undefined {
  if (allow.length > BROWSER_ALLOW_MAX) return undefined;
  return [
    `http://${new URL(DEMO_HOME).host}`,
    ...allow.flatMap((h) => [`http://${h.replace(/^\*\./, "")}`, `https://${h.replace(/^\*\./, "")}`]),
  ];
}

/** Chromium's own block list for a desktop: the deny list (*.x blocks x and its subdomains there). */
export function browserDeny(deny: string[]): string[] {
  return [...new Set(deny.map((h) => h.replace(/^\*\./, "")))].slice(0, BROWSER_ALLOW_MAX);
}

/** A desktop's site policy without its address (a cloud desktop sends it to the cloud: cloud-desks/client.ts). */
export function deskPolicy(cs: ComputerSettings, cookieHostList: string[]): DeskPolicy {
  const p = sitePolicyOf(cs);
  return { open: p.open, deny: p.deny, allow: cs.allow, cookieHosts: cookieHostList };
}

/** The egress proxy's settings for a desktop: sites, internal addresses, file rules and its transfer budget. */
export function egressDesk(ip: string, cs: ComputerSettings, cookieHostList: string[], only?: string[]) {
  const p = sitePolicyOf(cs);
  return {
    ip,
    // `only`: these sites and nothing else (a playbook check), whatever the workspace's policy
    open: only ? false : p.open,
    deny: p.deny,
    allow: only ?? cs.allow,
    cookieHosts: cookieHostList,
    internal: !saas() && cs.allowInternal,
    maxFileBytes: cs.maxFileMb * 1024 * 1024,
    types: cs.types,
    budgetBytes: sessionBudgetBytes(cs),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Egress proxy control (packages/desk/src/egress.ts): per-desktop allow-list, demo data and events.

export async function egress(method: string, path: string, body?: unknown): Promise<any> {
  return deskEgress(method, path, body);
}

async function demoEvents(ip: string | null, since: number): Promise<DemoEvent[]> {
  if (!ip) return [];
  const r = await egress("GET", `/__events?ip=${encodeURIComponent(ip)}&since=${since}`).catch(() => null);
  return (r?.events ?? []) as DemoEvent[];
}

// ---------------------------------------------------------------------------------------------------------------
// Start, the loop, finish

export async function startSession(
  ctx: TenantContext,
  b: { taskKey?: unknown; task?: unknown; botId?: unknown; queue?: unknown },
  opts: {
    skillId?: string;
    skillValues?: Record<string, string>;
    skillRun?: boolean;
    /**
     * A task a bot started from a chat with its computer tool (computer-chat.ts); startUrl is where to begin, when
     * the bot gave one. The chat watcher reports progress and the result in the conversation.
     */
    fallback?: { service: string; startUrl?: string | null; chat?: { roomId: string; runId: string | null } };
    /**
     * Wait in line instead of 409 when the bot's computer is busy or the server is full: the session is "queued"
     * and starts by itself (computer-runtime.ts dispatchQueued). The chat flow waits on it like any session.
     */
    queue?: boolean;
  } = {},
): Promise<{ id: string; status: "starting" | "queued"; position: number | null }> {
  requireAdmin(ctx);
  assertRunsHere("computers");
  const settings = await withTenant(db(), ctx.tenantId, (tx) => getSettings(tx, ctx.tenantId));
  assertTrialActive(settings);
  // Inferazo Cloud: the plan's month of computer-hours (plus top-ups); nothing is counted on an install.
  await assertComputerTime(ctx.tenantId);
  const lim = sessionLimits();
  const demo = typeof b.taskKey === "string" && b.taskKey ? demoTask(b.taskKey, !saas()) : undefined;
  if (b.taskKey && !demo) throw new HttpError(400, "Unknown task");
  const free = String(b.task ?? "").trim();
  if (!demo && !free) throw new HttpError(400, "Choose a task or write one");
  if (free.length > 1000) throw new HttpError(400, "Keep the task under 1,000 characters");
  const queue = opts.queue === true || b.queue === true;

  await reapOrphans(ctx.tenantId);
  const bot = await sessionBotRow(ctx, typeof b.botId === "string" && b.botId ? b.botId : undefined);
  const { computer, connector } = await ensureBotComputer(ctx, bot.id);
  await grantComputer(ctx, bot, connector.handle, connector.id);
  const homeCap = await homeCapFor(ctx.tenantId, runtimeLimits().homeCapBytes);
  if (homeOverCap(computer.homeBytes, homeCap))
    throw new HttpError(
      409,
      `${bot.name}'s computer holds more than its ${Math.round(homeCap / 1024 / 1024)} MB of files: reset or update it in the bot's settings first`,
      "home_full",
    );
  // A new task takes this computer: files kept from its earlier task (not saved) go with the old desktop.
  const holding = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select({ id: computerSessions.id })
      .from(computerSessions)
      .where(
        and(
          eq(computerSessions.tenantId, ctx.tenantId),
          eq(computerSessions.computerId, computer.id),
          isNotNull(computerSessions.filesUntil),
        ),
      ),
  );
  const busy = await computerBusy(ctx.tenantId, computer.id);
  if (busy && !queue)
    throw new HttpError(409, `${bot.name}'s computer is busy with another task: stop it first`, "busy");
  const claim = busy ? null : await claimSlotFor(ctx.tenantId, computer.id);
  const slot = claim?.ok === true;
  if (claim && !claim.ok && !queue)
    throw new HttpError(
      409,
      slotMessage(
        claim.reason,
        claim.reason === "plan" ? await desktopLimit(ctx.tenantId) : null,
        "start it with queue: true to wait in line, and it starts when one frees up",
      ),
      "computers_full",
    );
  if (slot) for (const h of holding) await releaseFiles(ctx.tenantId, h.id);

  const id = crypto.randomUUID();
  const task = demo ? demo.prompt : free;
  const status = slot ? "starting" : "queued";
  try {
    await withTenant(db(), ctx.tenantId, (tx) =>
      tx.insert(computerSessions).values({
        id,
        tenantId: ctx.tenantId,
        computerId: computer.id,
        botId: bot.id,
        taskKey: demo?.key ?? null,
        task,
        status,
        startedBy: ctx.userId,
        deadline: new Date(Date.now() + lim.seconds * 1000),
        skillId: opts.skillId ?? null,
        ...(opts.skillValues ? { teach: { values: opts.skillValues } } : {}),
        ...(opts.fallback
          ? { mode: opts.fallback.chat ? "chat" : "fallback", teach: { fallback: opts.fallback } }
          : {}),
      }),
    );
  } catch (e) {
    if (slot) releaseSlot(ctx.tenantId, computer.id);
    throw e;
  }
  await activity(ctx.tenantId, { id: ctx.userId, email: ctx.email }, "computer.session_start", id, {
    bot: bot.name,
    task: demo ? demo.title : free.slice(0, 200),
    ...(opts.skillId ? { skill: opts.skillId } : {}),
    ...(slot ? {} : { queued: true }),
  });
  if (!slot) {
    kickQueue();
    return { id, status: "queued", position: await queuePosition(ctx.tenantId, id) };
  }
  launch(ctx, id, connector.handle, { id: bot.id, name: bot.name }, computer.id);
  return { id, status: "starting", position: null };
}

type RunCtx = Pick<TenantContext, "tenantId" | "log">;

function launch(ctx: RunCtx, id: string, handle: string, bot: { id: string; name: string }, computerId: string) {
  const run = runSession(ctx, id, { handle, bot })
    .catch((e) => ctx.log.error("computer session failed", { target_id: id, error: (e as Error).message }))
    .finally(() => {
      running().delete(id);
      releaseSlot(ctx.tenantId, computerId);
      kickQueue();
    });
  running().set(id, run);
}

/**
 * Start a queued session now (the dispatcher holds a server slot for its computer): queued → starting, a fresh
 * deadline, then the normal loop. False when it was stopped or taken meanwhile.
 */
export async function launchQueued(tenantId: string, id: string): Promise<boolean> {
  const lim = sessionLimits();
  const taken = await withTenant(db(), tenantId, (tx) =>
    tx
      .update(computerSessions)
      .set({ status: "starting", deadline: new Date(Date.now() + lim.seconds * 1000) })
      .where(
        and(
          eq(computerSessions.tenantId, tenantId),
          eq(computerSessions.id, id),
          eq(computerSessions.status, "queued"),
        ),
      )
      .returning(),
  );
  const s = taken[0];
  if (!s) return false;
  // While it waited, the month's computer-hours may have run out or the plan ended (Inferazo Cloud).
  const out = await assertComputerTime(tenantId).then(
    () => null,
    (e: Error) => e.message,
  );
  if (out) {
    await setSession(tenantId, id, { status: "failed", error: out, finishedAt: new Date() });
    return false;
  }
  const conn = (
    await withTenant(db(), tenantId, (tx) =>
      tx
        .select()
        .from(connectors)
        .where(and(eq(connectors.tenantId, tenantId), eq(connectors.kind, "computer"))),
    )
  ).find((r) => r.config.computerId === s.computerId);
  const [bot] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(bots)
      .where(and(eq(bots.tenantId, tenantId), eq(bots.id, s.botId))),
  );
  if (!conn || !bot?.enabled) {
    await setSession(tenantId, id, {
      status: "failed",
      error: !conn ? "The bot's computer was removed" : "The bot was removed or switched off",
      finishedAt: new Date(),
    });
    return false;
  }
  for (const h of await withTenant(db(), tenantId, (tx) =>
    tx
      .select({ id: computerSessions.id })
      .from(computerSessions)
      .where(
        and(
          eq(computerSessions.tenantId, tenantId),
          eq(computerSessions.computerId, s.computerId),
          isNotNull(computerSessions.filesUntil),
        ),
      ),
  ))
    await releaseFiles(tenantId, h.id);
  launch({ tenantId, log: tenantLogger(tenantId) }, id, conn.handle, { id: bot.id, name: bot.name }, s.computerId);
  return true;
}

/**
 * Wake a bot's computer without a task (a person opens it to look, sign in or tidy up): a fresh desktop on its home
 * volume, registered with the egress proxy like a task's, Online-idle so it goes Offline after the idle time.
 */
export async function wakeBotComputer(ctx: TenantContext, c: typeof computers.$inferSelect) {
  if (await computerBusy(ctx.tenantId, c.id)) throw new HttpError(409, "The computer is busy with a task", "busy");
  await assertComputerTime(ctx.tenantId);
  await takeSlot(ctx.tenantId, c.id);
  try {
    const cs = await getComputerSettings(ctx.tenantId);
    const sites = sitePolicyOf(cs);
    const home = homeVolume(ctx.tenantId, c.id);
    await deskRunner().ensureHome(ctx.tenantId, home, await homeCapFor(ctx.tenantId, runtimeLimits().homeCapBytes));
    const hosts = c.botId ? await cookieHosts(ctx.tenantId, c.botId) : [];
    const started = await deskRunner().start({
      tenantId: ctx.tenantId,
      computerId: c.id,
      name: c.name,
      homeUrl: "about:blank",
      allow: sites.open ? undefined : browserAllow(cs.allow),
      deny: browserDeny(sites.deny),
      home: { volume: home, profile: await loginsOn(ctx.tenantId) },
      policy: deskPolicy(cs, hosts),
    });
    if (started.ip && c.botId) await egress("PUT", "/__desk", egressDesk(started.ip, cs, hosts)).catch(() => null);
    await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .update(computers)
        .set({ status: "idle", containerId: started.containerId, lastError: null, updatedAt: new Date() })
        .where(and(eq(computers.tenantId, ctx.tenantId), eq(computers.id, c.id))),
    );
  } catch (e) {
    throw new HttpError(503, `The computer did not start: ${(e as Error).message.slice(0, 200)}`, "start_failed");
  } finally {
    releaseSlot(ctx.tenantId, c.id);
  }
}

async function runSession(ctx: RunCtx, id: string, o: { handle: string; bot: { id: string; name: string } }) {
  const tenantId = ctx.tenantId;
  const s = await loadSession(tenantId, id);
  if (!s) return;
  const lim = sessionLimits();
  const deadline = s.deadline?.getTime() ?? Date.now() + lim.seconds * 1000;
  const demo = s.taskKey ? demoTask(s.taskKey, !saas()) : undefined;
  const startedAt = Date.now();
  let containerId: string | null = null;
  let ip: string | null = null;
  let cost = 0;
  let steps = 0;
  let model = "";
  const actor = { id: null, email: o.bot.name };
  let final: string | undefined;
  let poller: FilesPoller | null = null;
  let hold = false;
  try {
    const cs = await getComputerSettings(tenantId);
    const allow = cs.allow;
    const sites = sitePolicyOf(cs);
    // Skills: the one this task follows (Run on a skill), and the site playbooks the bot may use on any task.
    const { skill, playbooks } = await skillsForSession(tenantId, o.bot.id, s.skillId);
    const fb = (s.teach as { fallback?: { startUrl?: string } } | null)?.fallback;
    const fallbackUrl = typeof fb?.startUrl === "string" && fb.startUrl ? fb.startUrl : undefined;
    // The task gets a fresh desktop from the current image on the bot computer's home volume: one still up from an
    // earlier task (Online, idle) is replaced.
    const [pc] = await withTenant(db(), tenantId, (tx) =>
      tx
        .select()
        .from(computers)
        .where(and(eq(computers.tenantId, tenantId), eq(computers.id, s.computerId))),
    );
    if (pc?.containerId) await putToSleep(tenantId, s.computerId, pc.containerId);
    const home = homeVolume(tenantId, s.computerId);
    await deskRunner().ensureHome(tenantId, home, await homeCapFor(tenantId, runtimeLimits().homeCapBytes));
    await withTenant(db(), tenantId, (tx) =>
      tx
        .update(computers)
        .set({ status: "starting", doing: s.task.slice(0, 200), updatedAt: new Date() })
        .where(and(eq(computers.tenantId, tenantId), eq(computers.id, s.computerId))),
    );
    const loginHosts = await cookieHosts(tenantId, o.bot.id);
    // A task routed through the person's own computer (Inferazo Connect) runs on this server's desktops: the route
    // lives in this server's egress proxy.
    const connect = await import("./connect");
    const routed = connect.connectAvailable() && (await connect.routeFor(tenantId, s.startedBy)).route !== null;
    const started = await deskRunner().start({
      tenantId,
      computerId: s.computerId,
      name: pc?.name ?? "Bot computer",
      policy: deskPolicy(cs, loginHosts),
      here: routed,
      // A blank page until the egress proxy knows this desktop: the start page opens below, once it is registered.
      // Opened at boot it failed (ERR_TUNNEL_CONNECTION_FAILED) and every recording began on that error page.
      homeUrl: "about:blank",
      // the open web: no browser allow-list (the egress proxy decides), only the deny list; a list: the list
      allow: sites.open ? undefined : browserAllow(allow),
      deny: browserDeny(sites.deny),
      // the browser profile (sign-ins) stays in the home on an install and paid plans; the free trial keeps files only
      home: { volume: home, profile: await loginsOn(tenantId) },
      record: true,
      maxSeconds: lim.seconds + 60,
      downloads: {
        volume: deskVolumeName(tenantId, id),
        maxFileBytes: cs.maxFileMb * 1024 * 1024,
        types: cs.types,
        quotaBytes: sessionQuotaBytes(cs),
      },
    });
    containerId = started.containerId;
    ip = started.ip;
    if (ip) await egress("PUT", "/__desk", egressDesk(ip, cs, loginHosts)).catch(() => null);
    // Inferazo Connect: browse through the computer of the person who asked, when they connected one and switched
    // "Route Bot's traffic through this computer" on (connect.ts); otherwise the server's own network.
    if (ip) await (await import("./connect")).applyRoute(tenantId, s.startedBy, ip);
    // Now that the egress proxy knows this desktop (a cloud desktop's host registered it before answering), open the
    // start page. Opened at boot, before that, it failed with ERR_TUNNEL_CONNECTION_FAILED (21-22 Dec 2026, every
    // recording began on the error page).
    const startUrl = skill?.startUrl ?? fallbackUrl ?? (demo ? DEMO_HOME : "about:blank");
    if (startUrl !== "about:blank")
      await (await deskRunner().session(containerId))
        .call("open_url", { url: startUrl })
        .catch((e) => ctx.log.warn("start page not opened", { target_id: id, error: (e as Error).message }));
    poller = startFilesPoller(tenantId, id, containerId, ip, () => steps, actor);
    // Saved sessions (an install, paid plans): put this bot's sign-ins back before the task starts.
    if (await loginsOn(tenantId)) {
      await restoreSessions(
        tenantId,
        o.bot,
        containerId,
        skill?.startUrl ?? fallbackUrl ?? (demo ? DEMO_HOME : "about:blank"),
      ).catch((e) => ctx.log.warn("saved logins not restored", { target_id: id, error: (e as Error).message }));
    }
    await withTenant(db(), tenantId, (tx) =>
      tx
        .update(computers)
        .set({
          status: "running",
          containerId,
          botId: o.bot.id,
          doing: s.task.slice(0, 200),
          lastError: null,
          lastUsedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(eq(computers.tenantId, tenantId), eq(computers.id, s.computerId))),
    );
    await setSession(tenantId, id, { status: "running", containerId, deskIp: ip });

    const principal: Principal = { key: `bot:${o.bot.id}`, kind: "bot", id: o.bot.id, label: o.bot.name };
    const settings = await withTenant(db(), tenantId, (tx) => getSettings(tx, tenantId));
    // The model for "computers", then its backups (Model sources): a step whose model times out, errors, is rate
    // limited or answers empty is asked of the next one.
    const chain = await withTenant(db(), tenantId, (tx) => resolveModelChain(tx, tenantId, settings, "computers"));
    const resolved = chain[0] as ResolvedModel;
    const vision = saas() ? (process.env.COMPUTERS_MODEL ?? loadConfig().openrouter.defaultModel) : resolved.model;
    model = vision;

    const outcome = await runComputerTask(
      {
        call: async (tool, args): Promise<StepResult> => {
          // Nothing but looking while a person has the mouse and keyboard (the loop checks too; this closes the gap).
          if (tool !== "screenshot" && (await loadSession(tenantId, id))?.status === "paused")
            return { text: "A person has the computer: the step was not done.", isError: true };
          try {
            const r = await gw().gateway.callTool(tenantId, principal, `${o.handle}__${tool}`, args);
            const [first, second] = r.content;
            let meta: StepResult["meta"];
            try {
              meta = second ? JSON.parse(second.text) : undefined;
            } catch {}
            return { text: first?.text ?? "", meta, isError: r.isError };
          } catch (e) {
            if (e instanceof GatewayError && e.code === "approval_required" && e.approvalId) {
              await setSession(tenantId, id, { status: "waiting_approval", approvalId: e.approvalId });
              throw new ApprovalNeeded(e.approvalId);
            }
            if (e instanceof GatewayError) return { text: `Refused by the gateway: ${e.message}`, isError: true };
            throw e;
          }
        },
        model: async (messages: ModelMessage[]) => {
          const out = await chatWithFallback(
            chain,
            (m, i) => {
              const req = {
                model: i === 0 ? vision : m.model,
                messages,
                maxTokens: 600,
                temperature: 0,
                // Answer straight away: thinking doubles the time per step and the cost (tested 17 Dec, see docs).
                // noThinking sends each server its own switch (OpenRouter, Ollama, llama.cpp, vLLM).
                noThinking: true,
              };
              return chatWithUsage(
                {
                  provider: m.provider,
                  meter: PgSpendMeterFactory(),
                  tenantId,
                  pricing: m.pricing,
                  fallbackReserveUsd: 0.01,
                  metered: m.metered,
                  who: { botId: o.bot.id },
                },
                req,
              );
            },
            { describe: (m) => ({ model: m.model, source: m.sourceName }) },
          );
          const r: ChatResult = out.result;
          return { text: r.text, costUsd: r.usage.costUsd ?? 0 };
        },
        waitApproval: async (approvalId, until) => {
          for (;;) {
            const [a] = await withTenant(db(), tenantId, (tx) =>
              tx
                .select()
                .from(gatewayApprovals)
                .where(and(eq(gatewayApprovals.tenantId, tenantId), eq(gatewayApprovals.id, approvalId))),
            );
            // "approved" is set before the step runs; the result summary arrives when it has run.
            if (a && a.status !== "pending" && !(a.status === "approved" && !a.resultSummary)) {
              await setSession(tenantId, id, { status: "running", approvalId: null });
              return { status: a.status, result: a.resultSummary ?? undefined };
            }
            const cur = await loadSession(tenantId, id);
            if (cur?.status === "stopping") return { status: "rejected", result: "stopped" };
            if (Date.now() > until) return { status: "timeout" };
            await new Promise((r) => setTimeout(r, 800));
          }
        },
        onStep: async (st: LoopStep) => {
          steps = st.n;
          cost += st.costUsd ?? 0;
          await withTenant(db(), tenantId, (tx) =>
            tx.insert(computerSessionSteps).values({
              id: crypto.randomUUID(),
              tenantId,
              sessionId: id,
              n: st.n,
              kind: st.kind,
              tool: st.tool ?? null,
              args: st.args ?? null,
              thought: st.thought ?? null,
              summary: st.summary,
              result: st.result ?? null,
              url: st.url ?? null,
              thumb: st.thumb ?? null,
              approvalId: st.approvalId ?? null,
              ms: st.ms ?? null,
              costUsd: st.costUsd ?? null,
              isError: !!st.isError,
            }),
          );
          await setSession(tenantId, id, { steps, costUsd: cost });
          if (st.kind === "action" || st.kind === "approval") {
            await activity(
              tenantId,
              actor,
              st.kind === "approval" ? "computer.approval_asked" : "computer.action",
              id,
              {
                step: st.n,
                tool: st.tool,
                what: st.summary.slice(0, 200),
                ...(st.url ? { url: st.url.slice(0, 200) } : {}),
                // a command's output never goes to the activity log (its text and exit code only)
                ...(st.isError
                  ? {
                      error:
                        st.tool === "run_command" || st.tool === "read_output"
                          ? (/exit code -?\d+[^\]]*/.exec(st.result ?? "")?.[0] ?? "failed")
                          : (st.result ?? "").slice(0, 200),
                    }
                  : {}),
              },
            );
          }
        },
        control: async () => {
          const cur = await loadSession(tenantId, id);
          if (!cur || cur.status === "stopping" || cur.status === "stopped") return "stop";
          return cur.status === "paused" ? "pause" : "run";
        },
        // Sending limits (send-limits.ts): checked before a send is offered for approval, counted once it went out.
        sendGate: async (t: SendTarget) => {
          const no = await checkSend(
            tenantId,
            { botId: o.bot.id, botName: o.bot.name, channel: "computer", target: t.target },
            { perDay: cs.sendsPerDay, perTargetDay: cs.sendsPerTargetDay },
          );
          if (no)
            await activity(tenantId, actor, "computer.send_limited", id, {
              target: t.target.slice(0, 200),
              scope: no.scope,
            });
          return no;
        },
        sendDone: (t: SendTarget) => countSend(tenantId, { botId: o.bot.id, channel: "computer", target: t.target }),
        // robots.txt through the egress proxy, under this desktop's site policy (none without an egress proxy)
        robots: async (host: string) => {
          if (!ip || !deskEgressConfigured()) return null;
          const r = (await egress(
            "GET",
            `/__robots?ip=${encodeURIComponent(ip)}&host=${encodeURIComponent(host)}`,
          ).catch(() => null)) as { robots?: string | null } | null;
          return r?.robots ?? null;
        },
        // A sign-up form: creating an account always asks a person (computer-signup.ts); on-prem only, the trial
        // stops there.
        ...(!(await loginsOn(tenantId))
          ? {}
          : {
              needSignup: async (host: string, _url: string | undefined, until: number) =>
                (await import("./computer-signup")).waitForSignup(tenantId, id, o.bot.id, host, until, actor),
            }),
        // A person can be asked in both modes (a CAPTCHA, a question); signing in for the bot is on-prem only.
        needPerson: async (reason: string, until: number) => {
          await setSession(tenantId, id, { status: "waiting_person", needs: reason.slice(0, 300) });
          await activity(tenantId, actor, "computer.needs_person", id, { why: reason.slice(0, 200) });
          // A 2-step code: a secure form too, so a person can type the code (on a phone, from Approvals)
          // instead of taking over. The code is typed into the page and never kept.
          const form = /2-step verification code/.test(reason)
            ? await openCodeForm(tenantId, id, o.bot.id, reason, until)
            : null;
          try {
            for (;;) {
              const cur = await loadSession(tenantId, id);
              if (!cur || cur.status === "stopping" || cur.status === "stopped") return "stop" as const;
              if (cur.status === "running") return "run" as const;
              if (Date.now() > until) return "timeout" as const;
              await new Promise((r) => setTimeout(r, 800));
            }
          } finally {
            if (form) await closeCodeForm(tenantId, form).catch(() => {});
          }
        },
      },
      {
        task: s.task,
        startUrl: skill?.startUrl ?? fallbackUrl ?? (demo ? DEMO_HOME : undefined),
        ...(skill ? { skill: { ...skill, values: (s.teach?.values as Record<string, string>) ?? {} } } : {}),
        ...(playbooks.length ? { playbooks } : {}),
        maxSteps: lim.maxSteps,
        deadline,
        ...((await loginsOn(tenantId)) ? { logins: { passwordSites: await passwordSites(tenantId, o.bot.id) } } : {}),
        terminal: await terminalOn(tenantId, o.bot.id),
        pagesPerSiteMinute: cs.pagesPerSiteMinute,
        // Inferazo Connect: the person's allowed local addresses, when their computer carries this session.
        local: (await (await import("./connect")).routeFor(tenantId, s.startedBy).catch(() => null))?.local ?? [],
      },
    );

    const check = demo ? demo.check(await demoEvents(ip, startedAt - 5000), outcome.answer) : null;
    final = outcome.status;
    // "finishing" until the recording is saved and the desktop is gone; then the final status.
    // A run that did not finish keeps its reason as the error too (Found live 18 Dec: "failed" with an empty error).
    await setSession(tenantId, id, {
      status: "finishing",
      answer: outcome.answer,
      ...(outcome.status !== "done" ? { error: outcome.answer.slice(0, 500) } : {}),
      check,
      costUsd: cost,
      model,
    });
    // what was done and the screen it ended on, for the chat's result turn (computer-chat.ts)
    await withTenant(db(), tenantId, (tx) =>
      tx
        .update(computerSessions)
        .set({
          teach: sql`jsonb_set(coalesce(${computerSessions.teach}, '{}'::jsonb), '{final}', ${JSON.stringify({
            did: outcome.did ?? [],
            page: outcome.page ?? null,
          })}::jsonb, true)`,
        })
        .where(and(eq(computerSessions.tenantId, tenantId), eq(computerSessions.id, id))),
    ).catch(() => null);
  } catch (e) {
    final = "failed";
    await setSession(tenantId, id, { status: "finishing", error: (e as Error).message.slice(0, 500), model });
  } finally {
    if (poller) {
      await poller.stop();
      // Files nobody saved yet: the desktop stays a while so people can save them (not after a Stop).
      const cur = await loadSession(tenantId, id);
      hold =
        FILES_HOLD_MINUTES > 0 &&
        cur?.status !== "stopping" &&
        (cur?.downloads ?? []).some((d) => d.state === "completed" && !d.savedId);
    }
    // Recording to the workspace's storage, then the desktop goes away (or waits for its files to be saved).
    if (containerId) {
      try {
        const mp4 = await deskRunner().recording(containerId);
        if (mp4) {
          const key = `${tenantPrefix(tenantId)}/computers/${id}/recording.mp4`;
          await files().put(tenantId, key, mp4);
          await setSession(tenantId, id, { recordingKey: key, recordingBytes: mp4.length });
        }
      } catch (e) {
        ctx.log.warn("computer recording not saved", { target_id: id, error: (e as Error).message });
      }
      // The home's size, and a snapshot after a task that succeeded (computer-runtime.ts: at most one per 15 min).
      await afterTask(tenantId, s.computerId, containerId, id, final === "done");
    }
    // Inferazo Connect: what went out through the person's computer (hosts only), and the computer, which may stay
    // online for the next task or a person, stops using that person's connection.
    if (ip) {
      const connect = await import("./connect");
      await connect.logRouted(tenantId, id, ip, startedAt).catch(() => null);
      await egress("PATCH", "/__desk", { ip, route: null, local: [] }).catch(() => null);
    }
    if (hold && containerId) {
      const until = new Date(Date.now() + FILES_HOLD_MINUTES * 60_000);
      await setSession(tenantId, id, { filesUntil: until });
      await withTenant(db(), tenantId, (tx) =>
        tx
          .update(computers)
          .set({ status: "holding", doing: "Keeping downloaded files to save", updatedAt: new Date() })
          .where(and(eq(computers.tenantId, tenantId), eq(computers.id, s.computerId))),
      );
      const t = setTimeout(() => void releaseFiles(tenantId, id).catch(() => {}), FILES_HOLD_MINUTES * 60_000 + 1000);
      t.unref?.();
    } else if (containerId && (await loadSession(tenantId, id))?.status !== "stopping") {
      // Online for the idle time (people may look at it, take over, sign in), then Offline (computer-runtime.ts
      // sweepIdle); a waiting task takes it over sooner.
      await withTenant(db(), tenantId, (tx) =>
        tx
          .update(computers)
          .set({ status: "idle", doing: null, updatedAt: new Date() })
          .where(
            and(
              eq(computers.tenantId, tenantId),
              eq(computers.id, s.computerId),
              eq(computers.containerId, containerId ?? ""),
            ),
          ),
      );
    } else {
      if (containerId)
        await deskRunner()
          .stop(containerId)
          .catch(() => {});
      if (ip) await egress("DELETE", "/__desk", { ip }).catch(() => null);
      await withTenant(db(), tenantId, (tx) =>
        tx
          .update(computers)
          .set({ status: "stopped", containerId: null, doing: null, updatedAt: new Date() })
          .where(and(eq(computers.tenantId, tenantId), eq(computers.id, s.computerId))),
      );
    }
    const end = await loadSession(tenantId, id);
    const status = final ?? "stopped";
    await setSession(tenantId, id, { status, finishedAt: new Date() });
    await activity(
      tenantId,
      actor,
      "computer.session_end",
      id,
      {
        status,
        steps,
        seconds: Math.round((Date.now() - startedAt) / 1000),
        ...(end?.check ? { check: end.check.pass ? "passed" : "failed" } : {}),
        recorded: !!end?.recordingKey,
      },
      { model, costUsd: cost },
    );
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Downloads and the request log, polled while the desktop runs

interface FilesPoller {
  stop(): Promise<void>;
}

/**
 * Every 3 s: the desktop's download records and the browser's https writes (deskctl status), and the egress proxy's
 * plain-http writes and refused downloads, into the session record and the step log.
 */
function startFilesPoller(
  tenantId: string,
  id: string,
  containerId: string,
  ip: string | null,
  step: () => number,
  actor: { id: string | null; email: string | null },
): FilesPoller {
  let after = 0;
  let since = Date.now() - 5000;
  let busy: Promise<void> | null = null;
  const proxyBlocked: DeskFile[] = [];
  const once = async () => {
    const st = await deskRunner()
      .status(containerId, after)
      .catch(() => null);
    const ev = await demoEvents(ip, since);
    if (ev.length) since = Math.max(...ev.map((e) => e.at)) + 1;
    const requests = [
      ...(st?.requests ?? []).map((r) => ({ ...r, via: r.via ?? "browser" })),
      ...ev
        .filter((e) => e.kind === "write")
        .map((e) => ({
          method: e.method ?? "",
          host: e.host ?? "",
          path: e.path ?? "",
          size: e.size ?? null,
          at: e.at,
          via: "proxy" as const,
        })),
    ];
    for (const e of ev)
      if (e.kind === "blocked" && e.name && e.reason && e.reason !== "budget")
        proxyBlocked.push({
          name: e.name,
          size: 0,
          total: null,
          type: e.type || null,
          state: "blocked",
          reason:
            e.reason === "type"
              ? "this kind of file is not on the computer's list of file types"
              : "bigger than the largest file allowed",
          url: `http://${e.host}${e.path ?? ""}`,
          at: e.at,
        });
    if (st) after = st.next;
    await recordFiles(
      tenantId,
      id,
      { files: [...(st?.files ?? []), ...proxyBlocked], requests },
      step(),
      (action, detail) => activity(tenantId, actor, action, id, detail),
    );
  };
  const tick = () => {
    if (!busy) busy = once().finally(() => (busy = null));
  };
  const timer = setInterval(tick, 3000);
  timer.unref?.();
  return {
    async stop() {
      clearInterval(timer);
      await busy;
      await once().catch(() => {});
    },
  };
}

/** The hold on a finished session's files ended (or a person discarded them): the desktop and volume go. */
export async function releaseFiles(tenantId: string, id: string) {
  const s = await loadSession(tenantId, id);
  if (!s?.filesUntil || !s.containerId) return;
  await deskRunner()
    .stop(s.containerId)
    .catch(() => {});
  if (s.deskIp) await egress("DELETE", "/__desk", { ip: s.deskIp }).catch(() => null);
  await setSession(tenantId, id, { filesUntil: null, containerId: null });
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(computers)
      .set({ status: "stopped", containerId: null, doing: null, updatedAt: new Date() })
      .where(
        and(
          eq(computers.tenantId, tenantId),
          eq(computers.id, s.computerId),
          eq(computers.containerId, s.containerId ?? ""),
        ),
      ),
  );
}

export async function discardFiles(ctx: TenantContext, id: string) {
  requireAdmin(ctx);
  await mine(ctx, id);
  await releaseFiles(ctx.tenantId, id);
  await activity(ctx.tenantId, { id: ctx.userId, email: ctx.email }, "computer.files_discarded", id);
  return { ok: true };
}

/** Sessions left active by a server restart: closed as failed, their desktops removed. */
export async function reapOrphans(tenantId: string) {
  const rows = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(computerSessions)
      .where(and(eq(computerSessions.tenantId, tenantId), inArray(computerSessions.status, ACTIVE))),
  );
  const held = await withTenant(db(), tenantId, (tx) =>
    tx
      .select({ id: computerSessions.id, until: computerSessions.filesUntil })
      .from(computerSessions)
      .where(and(eq(computerSessions.tenantId, tenantId), isNotNull(computerSessions.filesUntil))),
  );
  for (const h of held) if (h.until && h.until.getTime() < Date.now()) await releaseFiles(tenantId, h.id);
  for (const r of rows) {
    if (r.status === "queued" || running().has(r.id) || Date.now() - r.createdAt.getTime() < 20_000) continue;
    if (r.containerId) {
      await deskRunner()
        .stop(r.containerId)
        .catch(() => {});
      await withTenant(db(), tenantId, (tx) =>
        tx
          .update(computers)
          .set({ status: "stopped", containerId: null, doing: null, updatedAt: new Date() })
          .where(
            and(
              eq(computers.tenantId, tenantId),
              eq(computers.id, r.computerId),
              eq(computers.containerId, r.containerId ?? ""),
            ),
          ),
      );
    }
    await setSession(tenantId, r.id, {
      status: "failed",
      error: "The server restarted during this task",
      finishedAt: new Date(),
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// People: watch, take over, give back, stop, approve (through Connectors approvals), list, replay

async function mine(ctx: TenantContext, id: string): Promise<Session> {
  const s = await loadSession(ctx.tenantId, id);
  if (!s) throw new HttpError(404, "Not found");
  return s;
}

/**
 * The session's terminal panel: on when the bot's Terminal switch is on; the commands and their output (live from
 * this process, else from the step log); an admin may open the interactive terminal while they have taken over.
 */
async function sessionTerminal(
  ctx: TenantContext,
  s: { id: string; botId: string; status: string },
  steps: { tool: string | null; summary: string; result: string | null }[],
) {
  const on = await terminalOn(ctx.tenantId, s.botId);
  const live = terminalLog(s.id);
  const fromSteps = steps
    .filter((x) => x.tool === "run_command" && x.summary.startsWith("Run: "))
    .map((x) => `\x1b[1;32m$\x1b[0m ${x.summary.slice(5)}\n${(x.result ?? "").replace(/^\[command [^\]]*\]\n?/, "")}\n`)
    .join("");
  if (!on && !live && !fromSteps) return null;
  return {
    on,
    log: live?.log ?? fromSteps,
    running: live?.running ?? false,
    canOpen: on && isAdmin(ctx) && s.status === "paused",
  };
}

export async function sessionDetail(ctx: TenantContext, id: string) {
  const s = await mine(ctx, id);
  const steps = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(computerSessionSteps)
      .where(and(eq(computerSessionSteps.tenantId, ctx.tenantId), eq(computerSessionSteps.sessionId, id)))
      .orderBy(asc(computerSessionSteps.n)),
  );
  let approval: null | { id: string; tool: string; summary: string } = null;
  if (s.status === "waiting_approval" && s.approvalId) {
    const [a] = await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .select()
        .from(gatewayApprovals)
        .where(and(eq(gatewayApprovals.tenantId, ctx.tenantId), eq(gatewayApprovals.id, s.approvalId ?? ""))),
    );
    const asked = [...steps].reverse().find((x) => x.kind === "approval");
    if (a?.status === "pending") approval = { id: a.id, tool: a.tool, summary: asked?.summary ?? a.argsSummary };
  }
  const demo = s.taskKey ? demoTask(s.taskKey, !saas()) : undefined;
  const lastUrl = [...steps].reverse().find((x) => x.url && /^https?:/.test(x.url))?.url;
  let site: string | null = null;
  try {
    site = lastUrl ? new URL(lastUrl).hostname : null;
  } catch {}
  return {
    id: s.id,
    mode: s.mode,
    skillId: s.skillId,
    needs: s.status === "waiting_person" ? s.needs : null,
    /** A 2-step code page: the secure form a person may fill instead of taking over. */
    form: s.status === "waiting_person" ? await sessionForm(ctx, s.id) : null,
    site,
    status: s.status,
    active: ACTIVE.includes(s.status),
    /** queued: its place in line for a free computer (1 = next). */
    position: s.status === "queued" ? await queuePosition(ctx.tenantId, s.id) : null,
    task: s.task,
    taskTitle: demo?.title ?? null,
    botId: s.botId,
    model: s.model,
    steps: steps.map((x) => ({
      n: x.n,
      kind: x.kind,
      tool: x.tool,
      thought: x.thought,
      summary: x.summary,
      result: x.result,
      url: x.url,
      thumb: x.thumb,
      isError: x.isError,
      at: x.createdAt,
    })),
    approval,
    /** The pages it visited, for the answer's link chips. */
    pages: visitedPages(steps),
    answer: s.answer,
    check: s.check,
    costUsd: Number(s.costUsd ?? 0),
    error: s.error,
    recording: s.recordingKey ? `/api/computer-sessions/${s.id}/recording` : null,
    downloads: (s.downloads ?? []).map((d) => ({
      name: d.name,
      size: d.size,
      total: d.total,
      type: d.type,
      state: d.state,
      reason: d.reason ?? null,
      savedId: d.savedId ?? null,
      at: d.at,
    })),
    requests: (s.requests ?? []).slice(-200),
    filesUntil: s.filesUntil && s.filesUntil.getTime() > Date.now() ? s.filesUntil : null,
    canSave:
      isAdmin(ctx) &&
      !!s.containerId &&
      (ACTIVE.includes(s.status) || (!!s.filesUntil && s.filesUntil.getTime() > Date.now())),
    terminal: await sessionTerminal(ctx, s, steps),
    createdAt: s.createdAt,
    finishedAt: s.finishedAt,
    deadline: s.deadline,
    secondsLeft:
      s.deadline && ACTIVE.includes(s.status) ? Math.max(0, Math.round((s.deadline.getTime() - Date.now()) / 1000)) : 0,
  };
}

export async function listSessions(ctx: TenantContext) {
  await reapOrphans(ctx.tenantId);
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(computerSessions)
      .where(eq(computerSessions.tenantId, ctx.tenantId))
      .orderBy(desc(computerSessions.createdAt))
      .limit(50),
  );
  const lim = sessionLimits();
  return {
    runsHere: runsHere("computers"),
    admin: isAdmin(ctx),
    mode: loadConfig().mode,
    limits: { seconds: lim.seconds, maxSteps: lim.maxSteps, freeText: lim.freeText },
    // Desktops at once (admins): this workspace's working, idle and waiting, against its plan and the server.
    desktops: isAdmin(ctx) && runsHere("computers") ? await desktopsNow(ctx.tenantId).catch(() => null) : null,
    tasks: [...DEMO_TASKS, ...(saas() ? [] : LOGIN_TASKS)].map((t) => ({
      key: t.key,
      title: t.title,
      prompt: t.prompt,
      approval: t.approval,
    })),
    logins: runsHere("computers") ? await listLogins(ctx) : { available: false, logins: [] },
    bots: isAdmin(ctx)
      ? (
          await withTenant(db(), ctx.tenantId, (tx) =>
            tx.select({ id: bots.id, name: bots.name }).from(bots).where(eq(bots.tenantId, ctx.tenantId)),
          )
        ).sort((a, b) => a.name.localeCompare(b.name))
      : [],
    allow: runsHere("computers") ? await allowList(ctx.tenantId) : [],
    settings: runsHere("computers") ? await getComputerSettings(ctx.tenantId) : null,
    settingsLimits: settingsLimits(),
    demoHome: DEMO_HOME,
    sessions: rows.map((s) => ({
      id: s.id,
      mode: s.mode,
      status: s.status,
      task: s.task,
      taskTitle: s.taskKey ? (demoTask(s.taskKey, !saas())?.title ?? null) : null,
      steps: s.steps,
      costUsd: Number(s.costUsd ?? 0),
      check: s.check,
      answer: s.answer,
      recording: s.recordingKey ? `/api/computer-sessions/${s.id}/recording` : null,
      createdAt: s.createdAt,
      finishedAt: s.finishedAt,
      seconds: s.finishedAt ? Math.round((s.finishedAt.getTime() - s.createdAt.getTime()) / 1000) : null,
    })),
  };
}

/** A 10-minute screen link for the session's desktop: view-only for everyone, control for an admin taking over. */
export async function sessionView(ctx: TenantContext, id: string, interactive: boolean) {
  const s = await mine(ctx, id);
  if (!ACTIVE.includes(s.status) || !s.containerId)
    throw new HttpError(409, "The computer is not running", "not_running");
  return viewLink(ctx, s.computerId, interactive);
}

/** The admin's interactive terminal: only while they have taken over, and only with the bot's Terminal switch on. */
export async function terminalLink(ctx: TenantContext, id: string) {
  requireAdmin(ctx);
  const s = await mine(ctx, id);
  if (s.status !== "paused") throw new HttpError(409, "Take over the computer first", "not_taken_over");
  if (!(await terminalOn(ctx.tenantId, s.botId)))
    throw new HttpError(403, "The terminal is off for this bot (Computers → Terminal)", "terminal_off");
  const link = await terminalSocketLink(ctx, s.computerId);
  await activity(ctx.tenantId, { id: ctx.userId, email: ctx.email }, "computer.terminal_opened", id);
  return link;
}

export async function takeOver(ctx: TenantContext, id: string) {
  requireAdmin(ctx);
  const s = await mine(ctx, id);
  if (!["running", "waiting_approval", "waiting_person"].includes(s.status))
    throw new HttpError(409, "There is nothing to take over", "not_running");
  await setSession(ctx.tenantId, id, { status: "paused" });
  // On-prem, the person may sign in to an allowed site themselves: cookies pass while they have control.
  if (s.deskIp && (await loginsOn(ctx.tenantId)))
    await egress("PATCH", "/__desk", { ip: s.deskIp, person: true }).catch(() => null);
  await activity(ctx.tenantId, { id: ctx.userId, email: ctx.email }, "computer.take_over", id);
  return { ...(await sessionView(ctx, id, true)), status: "paused" };
}

export async function giveBack(ctx: TenantContext, id: string, b: { keepSignedIn?: unknown } = {}) {
  requireAdmin(ctx);
  const s = await mine(ctx, id);
  if (s.status !== "paused") throw new HttpError(409, "The bot already has the computer");
  // "Keep this bot signed in to <site>": save that site's sign-in for the bot before it gets the computer back.
  let saved: Awaited<ReturnType<typeof saveSessionFromDesk>> | null = null;
  if (b.keepSignedIn) saved = await saveSessionFromDesk(ctx, s, b.keepSignedIn);
  if (s.deskIp && (await loginsOn(ctx.tenantId)))
    await egress("PATCH", "/__desk", {
      ip: s.deskIp,
      person: false,
      cookieHosts: await cookieHosts(ctx.tenantId, s.botId),
    }).catch(() => null);
  await setSession(ctx.tenantId, id, { status: s.approvalId ? "waiting_approval" : "running", needs: null });
  await activity(ctx.tenantId, { id: ctx.userId, email: ctx.email }, "computer.give_back", id, {
    ...(saved ? { keptSignedIn: saved.site } : {}),
  });
  return { status: "running", saved };
}

/**
 * "Sign in to <site>" from the chat (Grok Bot's Vault sign-in card): the person types a username and password in a
 * secure form; the server types them into the sign-in page of this session's running computer (deskctl fill_login:
 * the page and the form must be on that site, the recording pauses, every password field is masked) and, with
 * `save`, keeps them as a Login in the vault for this bot. No model sees them, and no log, step or result holds them.
 * On-prem only (the trial refuses with 403). Allowed for an admin or the person who started this computer task.
 * Answers the outcome only: signed_in, needs_code, captcha or still_login.
 */
export async function signInForPerson(
  ctx: TenantContext,
  id: string,
  b: { site?: unknown; username?: unknown; password?: unknown; save?: unknown; autoSubmit?: unknown },
) {
  if (!(await loginsOn(ctx.tenantId)))
    throw new HttpError(403, "Signing in to sites is part of the paid plans and your own server", "not_available");
  const s = await mine(ctx, id);
  if (!isAdmin(ctx) && s.startedBy !== ctx.userId)
    throw new HttpError(403, "Only an admin or the person who asked the bot can sign it in", "forbidden");
  if (!["running", "waiting_approval", "waiting_person", "paused"].includes(s.status) || !s.containerId)
    throw new HttpError(409, "The computer is not running", "not_running");
  const site = normaliseSite(b.site);
  if (!(await allowed(ctx.tenantId, site)))
    throw new HttpError(400, "Only a site on the computer's allow-list can be signed in to", "site_not_allowed");
  const username = typeof b.username === "string" ? b.username.slice(0, 200) : "";
  const password = typeof b.password === "string" ? b.password : "";
  if (!password || password.length > 500) throw new HttpError(400, "Give the password (up to 500 characters)");
  const save = b.save === true;
  const card = await signInCard(ctx, id);
  if (save && !card.canSave)
    throw new HttpError(
      403,
      "Saving this login is off: an admin can let members save their own logins (Settings → Vault)",
      "save_off",
    );
  // the sign-in form's POST must pass the egress proxy (it lets forms through only for signed-in hosts)
  if (s.deskIp)
    await egress("PATCH", "/__desk", {
      ip: s.deskIp,
      cookieHosts: [...new Set([...(await cookieHosts(ctx.tenantId, s.botId)), site])],
    }).catch(() => null);
  let state = "unknown";
  try {
    const r = await (await deskRunner().session(s.containerId)).call("fill_login", { site, username, password });
    state = String(r.meta?.state ?? "unknown");
  } catch (e) {
    // deskctl answers fixed sentences; never pass on anything that might carry a value
    const msg = String((e as Error).message ?? "")
      .split(password)
      .join("[hidden]")
      .split(username || "\u0000")
      .join("[hidden]");
    await activity(ctx.tenantId, { id: ctx.userId, email: ctx.email }, "computer.sign_in", id, {
      site,
      by: "person",
      outcome: "error",
    });
    throw new HttpError(409, `Could not sign in to ${site}: ${msg.replace(/^Error:\s*/, "").slice(0, 200)}`);
  }
  let saved = false;
  if (save && state !== "still_login") {
    if (card.saveTo === "bot")
      await saveVaultLogin(ctx, {
        botIds: [s.botId],
        site,
        value: { username, password },
        linked: null,
        loginUrl: null,
        autoSubmit: b.autoSubmit === true,
      });
    // a member's own login: used only in computer tasks they start, never shown to anyone
    else await savePersonalLogin(ctx, site, { username, password });
    saved = true;
  }
  await activity(ctx.tenantId, { id: ctx.userId, email: ctx.email }, "computer.sign_in", id, {
    site,
    by: "person",
    outcome: state,
    ...(saved ? { savedToVault: card.saveTo } : {}),
  });
  // signed in: the bot carries on (it was waiting for a person to sign in)
  if (state === "signed_in" && s.status === "waiting_person")
    await setSession(ctx.tenantId, id, { status: "running", needs: null });
  return { site, state, saved };
}

/**
 * What the chat's "Sign in to <site>" card may offer this person for this session (GET .../sign-in):
 * `canSave` says whether to show "Securely save to Bot's Vault"; `saveTo` is where it goes: "bot" (an admin: a
 * shared vault Login for this bot) or "personal" (a member who started the task, when the admin turned "Members can
 * save their own logins" on: their own login, used only in tasks they start). In the trial nothing is available.
 */
export async function signInCard(ctx: TenantContext, id: string) {
  if (!(await loginsOn(ctx.tenantId))) return { available: false as const, canSave: false, saveTo: null };
  const s = await mine(ctx, id);
  const starter = s.startedBy === ctx.userId;
  if (!isAdmin(ctx) && !starter) throw new HttpError(403, "Only an admin or the person who asked the bot", "forbidden");
  if (isAdmin(ctx)) return { available: true as const, canSave: true, saveTo: "bot" as const };
  const on = (await loadVaultSwitches(ctx.tenantId)).membersSaveLogins;
  return { available: true as const, canSave: on, saveTo: on ? ("personal" as const) : null };
}

/** A bot's saved logins changed: tell the egress proxy for its running desktop, if any. */
export async function refreshDeskEgress(tenantId: string, botId: string) {
  const rows = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(computerSessions)
      .where(
        and(
          eq(computerSessions.tenantId, tenantId),
          eq(computerSessions.botId, botId),
          inArray(computerSessions.status, ACTIVE),
        ),
      ),
  );
  for (const r of rows)
    if (r.deskIp)
      await egress("PATCH", "/__desk", { ip: r.deskIp, cookieHosts: await cookieHosts(tenantId, botId) }).catch(
        () => null,
      );
}

export async function stopSession(ctx: TenantContext, id: string) {
  requireAdmin(ctx);
  const s = await mine(ctx, id);
  if (!ACTIVE.includes(s.status)) return { status: s.status };
  await activity(ctx.tenantId, { id: ctx.userId, email: ctx.email }, "computer.stop", id);
  if (running().has(id)) {
    await setSession(ctx.tenantId, id, { status: "stopping" });
    if (s.approvalId)
      await gw()
        .gateway.reject(ctx.tenantId, s.approvalId, {
          key: `user:${ctx.userId}`,
          kind: "user",
          id: ctx.userId,
          label: ctx.email,
        })
        .catch(() => {});
    return { status: "stopping" };
  }
  if (s.containerId)
    await deskRunner()
      .stop(s.containerId)
      .catch(() => {});
  await setSession(ctx.tenantId, id, { status: "stopped", finishedAt: new Date() });
  return { status: "stopped" };
}

export async function recordingFile(ctx: TenantContext, id: string): Promise<Buffer> {
  const s = await mine(ctx, id);
  if (!s.recordingKey) throw new HttpError(404, "No recording");
  await activity(ctx.tenantId, { id: ctx.userId, email: ctx.email }, "computer.replay", id);
  return files().get(ctx.tenantId, s.recordingKey);
}
