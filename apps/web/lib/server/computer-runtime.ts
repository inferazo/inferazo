import { createReadStream, createWriteStream } from "node:fs";
import { loadConfig, tenantLogger, tenantPrefix } from "@inferazo/core";
import {
  type ComputerSnapshot,
  computerSessions,
  computers,
  connectors,
  gatewayScopes,
  logActivity,
  withTenant,
} from "@inferazo/db";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { createComputer } from "./computers";
import { ADMIN_ROLES, type TenantContext } from "./context";
import { deskHomeName, deskRunner } from "./desk";
import { deskEgress } from "./desk-egress";
import { desktopLimit, homeCapFor } from "./entitlements";
import { assertRunsHere, runsHere } from "./features";
import { HttpError } from "./http";
import { db, files } from "./services";

/**
 * The computer runtime: each Bot has its own computer, kept between tasks like Grok Bot's cloud computer.
 *
 *   One computer per bot   made on first use (computers.botId), with its own gateway connector. Its home folder is a
 *                          named Docker volume (iz-desk-home-<hex>, keyed by workspace + computer) mounted at
 *                          /home/desk: files the bot or a person made there stay, and on an install so does the
 *                          browser profile, so sign-ins stay. The root filesystem stays read-only and every task
 *                          still gets a fresh container from the current desk image (and a fresh downloads volume).
 *                          Inferazo Cloud keeps files but never the browser profile (no saved logins there).
 *   Awake / Asleep         the desktop is up while a task runs and for a short idle time after it (people can look at
 *                          it, take over, sign in), then the container is removed: Asleep, the home volume kept.
 *   Concurrency            one task at a time per bot computer; at most COMPUTERS_MAX_RUNNING desktops up on the whole
 *                          server (saas 2, on-prem 4). An idle desktop gives way to a waiting task. Tasks started with
 *                          {queue: true} wait in line (status "queued") and start oldest first when a computer frees
 *                          up; without it a full server answers 409 computers_full, a busy bot computer 409 busy.
 *   Snapshots              after each successful task (at most one per COMPUTER_SNAPSHOT_MIN_MINUTES, default 15),
 *                          a gzip tar of the home (no Downloads, caches or locks) to the workspace's storage; the last
 *                          3 are kept. Reset restores the newest; Update removes installed apps and keeps the rest.
 *   Clean-up               Inferazo Cloud deletes a bot computer (home and snapshots) unused for 14 days, and caps
 *                          its home at 1 GB: past it the computer refuses new tasks until it is reset or updated.
 *
 * Everything here is per tenant except the server-wide count, which reads every tenant's live desktops through the
 * live_desk_computers() and queued_computer_sessions() functions (ids, states and times only).
 */

const saas = () => loadConfig().mode === "saas";
const isAdmin = (ctx: TenantContext) => (ADMIN_ROLES as readonly string[]).includes(ctx.role);
function requireAdmin(ctx: TenantContext) {
  if (!isAdmin(ctx)) throw new HttpError(403, "Only workspace admins can do this", "forbidden");
}

// ---------------------------------------------------------------------------------------------------------------
// Limits

export interface RuntimeLimits {
  /** Longest task. */
  seconds: number;
  /** Most steps (model turns) in a task. */
  maxSteps: number;
  /** Desktops up at once on the whole server, all workspaces together. */
  maxRunning: number;
  /** Minutes a desktop stays up (Awake) after its task before it is removed. */
  idleMinutes: number;
  /** Largest home folder (0 = no limit). */
  homeCapBytes: number;
  /** Snapshots kept per computer. */
  snapshotsKept: number;
  /** At most one automatic snapshot per this many minutes. */
  snapshotMinMinutes: number;
  /** Bot computers unused this many days are deleted with their home (0 = never). */
  staleDays: number;
}

/**
 * The numbers, and why (env overrides each):
 *   seconds / maxSteps   the 17 Dec acceptance run took 25-103 s for 1-12 actions on the local model, about 5-9 s a
 *                        step. A real errand on the open web (fill a form, build a list of 25) is 40-120 steps, so an
 *                        install gets 150 steps and 30 minutes (~12 s a step of headroom); nobody else waits for its
 *                        hardware. Inferazo Cloud shares 2 desktops between every visitor, so it gets 60 steps and
 *                        10 minutes: enough for a few-minute task, short enough that the queue moves.
 *   maxRunning           saas 2 (the user's decision for the shared server: 2 x 1.5 GB RAM, 1 CPU each); on-prem 4
 *                        (a modest office server; raise it on bigger hardware).
 *   idleMinutes          saas 3 (slots are scarce, and a waiting task takes an idle desktop anyway), on-prem 15
 *                        (time to look at the result or sign in on the screen before it goes to sleep).
 *   homeCapBytes         saas 1 GB (per computer, on our disk); on-prem 10 GB.
 *   staleDays            saas 14 (trial workspaces come and go; homes on our disk are not kept forever); on-prem never.
 */
export function runtimeLimits(
  env: Record<string, string | undefined> = process.env,
  mode: "saas" | "onprem" = saas() ? "saas" : "onprem",
): RuntimeLimits {
  const trial = mode === "saas";
  const num = (v: string | undefined, d: number) => {
    const n = Number(v);
    return v !== undefined && v !== "" && Number.isFinite(n) && n >= 0 ? n : d;
  };
  return {
    seconds: num(env.COMPUTER_SESSION_SECONDS, trial ? 600 : 1800),
    maxSteps: num(env.COMPUTER_SESSION_MAX_STEPS, trial ? 60 : 150),
    maxRunning: Math.max(1, num(env.COMPUTERS_MAX_RUNNING, trial ? 2 : 4)),
    idleMinutes: num(env.COMPUTERS_IDLE_MINUTES, trial ? 3 : 15),
    homeCapBytes: num(env.COMPUTER_HOME_MAX_MB, trial ? 1024 : 10 * 1024) * 1024 * 1024,
    snapshotsKept: Math.max(1, num(env.COMPUTER_SNAPSHOTS_KEPT, 3)),
    snapshotMinMinutes: num(env.COMPUTER_SNAPSHOT_MIN_MINUTES, 15),
    staleDays: num(env.COMPUTER_STALE_DAYS, trial ? 14 : 0),
  };
}

/** The home is over its cap: the computer takes no new task until it is reset or updated. */
export function homeOverCap(homeBytes: number | null | undefined, capBytes: number): boolean {
  return capBytes > 0 && (homeBytes ?? 0) > capBytes;
}

// ---------------------------------------------------------------------------------------------------------------
// One computer per bot

type Computer = typeof computers.$inferSelect;

/** The name a bot's own computer gets (unique per bot; people see "<bot>'s computer"). */
export function botComputerName(botId: string): string {
  return `Bot computer ${botId.replace(/[^A-Za-z0-9]/g, "").slice(0, 12)}`;
}

export async function findBotComputer(tenantId: string, botId: string): Promise<Computer | null> {
  const rows = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(computers)
      .where(and(eq(computers.tenantId, tenantId), eq(computers.botId, botId)))
      .orderBy(asc(computers.createdAt)),
  );
  return rows.find((r) => r.name === botComputerName(botId)) ?? null;
}

async function connectorOf(tenantId: string, computerId: string) {
  const rows = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(connectors)
      .where(and(eq(connectors.tenantId, tenantId), eq(connectors.kind, "computer"))),
  );
  return rows.find((r) => r.config.computerId === computerId) ?? null;
}

/** The bot's own computer and its gateway connector, made on first use. */
export async function ensureBotComputer(ctx: TenantContext, botId: string) {
  let c = await findBotComputer(ctx.tenantId, botId);
  if (!c) {
    const name = botComputerName(botId);
    let id: string | null = null;
    try {
      id = (await createComputer(ctx, name)).id;
    } catch (e) {
      if (!(e instanceof HttpError && e.status === 409)) throw e; // made a moment ago by a parallel request
    }
    await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .update(computers)
        .set({ botId, updatedAt: new Date() })
        .where(and(eq(computers.tenantId, ctx.tenantId), eq(computers.name, name))),
    );
    c = await findBotComputer(ctx.tenantId, botId);
    if (c && id) {
      await withTenant(db(), ctx.tenantId, (tx) =>
        logActivity(tx, {
          tenantId: ctx.tenantId,
          actorId: ctx.userId,
          actorEmail: ctx.email,
          action: "computer.bot_computer",
          targetType: "computer",
          targetId: c?.id ?? "",
          detail: { bot: botId },
        }),
      );
    }
  }
  if (!c) throw new HttpError(500, "Could not set up the bot's computer");
  const connector = await connectorOf(ctx.tenantId, c.id);
  if (!connector) throw new HttpError(409, "This computer has no gateway connector");
  return { computer: c, connector };
}

export const homeVolume = (tenantId: string, computerId: string) => deskHomeName(tenantId, computerId);

// ---------------------------------------------------------------------------------------------------------------
// Server-wide slots

export interface LiveDesk {
  tenantId: string;
  id: string;
  containerId: string;
  status: string;
  updatedAt: Date;
}

const rt = () => {
  const g = globalThis as unknown as {
    __izCompRt?: {
      claims: Set<string>;
      maintenance: Set<string>;
      lock: Promise<void>;
      timer?: ReturnType<typeof setInterval>;
      lastStaleSweep: number;
      /** The desk host's slot count, as last read (serverDesktopCap). */
      hostSlots?: { n: number; at: number };
    };
  };
  g.__izCompRt ??= { claims: new Set(), maintenance: new Set(), lock: Promise.resolve(), lastStaleSweep: 0 };
  return g.__izCompRt;
};

const key = (tenantId: string, computerId: string) => `${tenantId}:${computerId}`;

/** One slot decision at a time in this process (the loop and the desktops run in the web process). */
async function locked<T>(fn: () => Promise<T>): Promise<T> {
  const s = rt();
  const prev = s.lock;
  let done!: () => void;
  s.lock = new Promise<void>((r) => {
    done = r;
  });
  await prev;
  try {
    return await fn();
  } finally {
    done();
  }
}

export async function liveDesks(): Promise<LiveDesk[]> {
  const r = await db().execute<{
    tenant_id: string;
    id: string;
    container_id: string;
    status: string;
    updated_at: Date | string;
  }>(sql`select * from live_desk_computers()`);
  return r.rows.map((x) => ({
    tenantId: x.tenant_id,
    id: x.id,
    containerId: x.container_id,
    status: x.status,
    updatedAt: new Date(x.updated_at),
  }));
}

/**
 * Can a desktop start for this computer now, and which idle desktops must go to make room? Pure: live is every
 * desktop that is up on the server; claims are desktops being started (not yet recorded); a computer's own idle
 * desktop does not count against it (its new task replaces it). Idle ("idle") desktops give way, oldest first;
 * desktops working, being started or holding files for a person do not.
 */
export function planSlot(
  live: Pick<LiveDesk, "tenantId" | "id" | "status" | "updatedAt">[],
  claims: Iterable<string>,
  max: number,
  forKey: string,
  /** The workspace's own cap (its plan's desktops at once; null = none, an install). */
  tenantMax: number | null = null,
): { ok: boolean; evict: string[]; reason?: "server" | "plan" } {
  const others = live.filter((d) => key(d.tenantId, d.id) !== forKey);
  const busy = new Set([...others.filter((d) => d.status !== "idle").map((d) => key(d.tenantId, d.id)), ...claims]);
  busy.delete(forKey);
  const idle = others
    .filter((d) => d.status === "idle" && !busy.has(key(d.tenantId, d.id)))
    .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime());
  const evict = new Set<string>();
  if (tenantMax !== null) {
    const tenant = forKey.split(":")[0];
    const mine = (k: string) => k.split(":")[0] === tenant;
    const myBusy = [...busy].filter(mine).length;
    if (myBusy >= tenantMax) return { ok: false, evict: [], reason: "plan" };
    // The workspace's own idle desktops give way first when it is at its cap.
    const myIdle = idle.filter((d) => d.tenantId === tenant);
    const myOver = myBusy + myIdle.length + 1 - tenantMax;
    for (const d of myIdle.slice(0, Math.max(0, myOver))) evict.add(key(d.tenantId, d.id));
  }
  if (busy.size >= max) return { ok: false, evict: [], reason: "server" };
  const rest = idle.filter((d) => !evict.has(key(d.tenantId, d.id)));
  const over = busy.size + rest.length + 1 - max;
  if (over > 0) for (const d of rest.slice(0, over)) evict.add(key(d.tenantId, d.id));
  return { ok: true, evict: [...evict] };
}

/**
 * Desktops on this server that are not in the computers table: cloud desktops rented by other installs
 * (cloud-desks/host.ts, one open cloud_desk_runs row each). They take a slot and count against their workspace's plan
 * like its own bot computers, so a plan's "desktops at once" covers both. Never idle, so never put to sleep here.
 */
async function cloudRunDesks(): Promise<LiveDesk[]> {
  const r = await db()
    .execute<{ tenant_id: string; id: string }>(sql`select tenant_id, id from cloud_desk_open_runs()`)
    .catch(() => ({ rows: [] as { tenant_id: string; id: string }[] }));
  return r.rows.map((x) => ({
    tenantId: x.tenant_id,
    id: `cloudrun-${x.id}`,
    containerId: "",
    status: "working",
    updatedAt: new Date(0),
  }));
}

/**
 * Desktops up at once on this whole server, all workspaces together (the second cap after each plan's own).
 * COMPUTERS_MAX_RUNNING when set. Otherwise, with desktops on the desk host (KVM microVMs, apps/desk-host), the desk
 * host's slot count (DESK_HOST_SLOTS, read from its /v1/health, cached a minute), since the host is sized for them;
 * else runtimeLimits() (saas 2 for Docker desktops on the shared app server, on-prem 4). Before 18 Dec 2026 the hosted
 * service always used 2, below the 4 the Team plan sells (DECISIONS "Desktops at once").
 */
export async function serverDesktopCap(env: Record<string, string | undefined> = process.env): Promise<number> {
  const base = runtimeLimits(env).maxRunning;
  if (env.COMPUTERS_MAX_RUNNING) return base;
  const local = deskRunner().local as { kind: string; overview?: () => Promise<{ health?: { slots?: unknown } }> };
  if (local.kind !== "vm" || !local.overview) return base;
  const c = rt();
  if (c.hostSlots && Date.now() - c.hostSlots.at < 60_000) return c.hostSlots.n;
  const n = await local
    .overview()
    .then((o) => Number(o.health?.slots))
    .catch(() => Number.NaN);
  const slots = Number.isFinite(n) && n >= 1 ? Math.floor(n) : (c.hostSlots?.n ?? base);
  c.hostSlots = { n: slots, at: Date.now() };
  return slots;
}

export type SlotRefusal = "plan" | "server" | "starting";

/**
 * Take a slot for this computer (removing idle desktops if needed), or say why not: "plan" = the workspace runs its
 * plan's desktops at once already, "server" = the whole server is full, "starting" = this computer is being started.
 * The limit lives here (and only here): the plan's concurrentDesktops (packages/core/src/plans.ts, via
 * entitlements.desktopLimit) per workspace, and serverDesktopCap() for the server; the same for Docker desktops
 * (docker-proxy) and microVMs (desk host), whose own per-workspace caps are only a backstop above the largest plan.
 */
export async function claimSlotFor(
  tenantId: string,
  computerId: string,
): Promise<{ ok: true } | { ok: false; reason: SlotRefusal }> {
  // The plan's desktops at once (Inferazo Cloud); an install has none of its own, only the server's cap.
  const tenantMax = await desktopLimit(tenantId).catch(() => null);
  const max = await serverDesktopCap();
  return locked(async () => {
    const k = key(tenantId, computerId);
    if (rt().claims.has(k)) return { ok: false, reason: "starting" } as const;
    const live = await liveDesks();
    const plan = planSlot([...live, ...(await cloudRunDesks())], rt().claims, max, k, tenantMax);
    if (!plan.ok) return { ok: false, reason: plan.reason ?? "server" } as const;
    for (const e of plan.evict) {
      const d = live.find((x) => key(x.tenantId, x.id) === e);
      if (d) await putToSleep(d.tenantId, d.id, d.containerId).catch(() => {});
    }
    rt().claims.add(k);
    return { ok: true } as const;
  });
}

/** claimSlotFor() as a yes or no. */
export async function claimSlot(tenantId: string, computerId: string): Promise<boolean> {
  return (await claimSlotFor(tenantId, computerId)).ok;
}

/** claimSlotFor(), or a 409 computers_full that says whose limit it is (the plan's or the server's). */
export async function takeSlot(tenantId: string, computerId: string, then?: string): Promise<void> {
  const r = await claimSlotFor(tenantId, computerId);
  if (r.ok) return;
  const limit = r.reason === "plan" ? await desktopLimit(tenantId).catch(() => null) : null;
  throw new HttpError(409, slotMessage(r.reason, limit, then), r.reason === "starting" ? "busy" : "computers_full");
}

/** What a person is told when no desktop can start now. */
export function slotMessage(reason: SlotRefusal, limit: number | null, then = "try again in a minute"): string {
  if (reason === "plan" && limit !== null)
    return `Your plan runs ${limit} desktop${limit === 1 ? "" : "s"} at once and ${limit === 1 ? "it is" : "all are"} busy: ${then}, or stop a task on Settings › Bot's computer`;
  if (reason === "starting") return `This computer is starting: ${then}`;
  return `Every computer on this server is busy: ${then}`;
}

/**
 * This workspace's desktops right now, for admins (Settings › Bot's computer, Plan & billing): how many are working
 * (tasks, being started, cloud desktops rented to its linked servers), how many are idle (awake after a task; they
 * give way to a new one), how many tasks wait in line, and the limits. Other workspaces' desktops are not shown.
 */
export async function desktopsNow(tenantId: string): Promise<{
  working: number;
  idle: number;
  queued: number;
  limit: number | null;
  serverMax: number;
}> {
  const [live, cloud, limit, serverMax, queued] = await Promise.all([
    liveDesks(),
    cloudRunDesks(),
    desktopLimit(tenantId).catch(() => null),
    serverDesktopCap(),
    db().execute<{ tenant_id: string }>(sql`select tenant_id from queued_computer_sessions(500)`),
  ]);
  const mine = [...live, ...cloud].filter((d) => d.tenantId === tenantId);
  const claimed = [...rt().claims].filter(
    (k) => k.startsWith(`${tenantId}:`) && !mine.some((d) => key(d.tenantId, d.id) === k),
  ).length;
  return {
    working: mine.filter((d) => d.status !== "idle").length + claimed,
    idle: mine.filter((d) => d.status === "idle").length,
    queued: queued.rows.filter((r) => r.tenant_id === tenantId).length,
    limit,
    serverMax,
  };
}

/** The desktop for this computer was recorded (or never started): the claim ends. */
export function releaseSlot(tenantId: string, computerId: string) {
  rt().claims.delete(key(tenantId, computerId));
}

export function inMaintenance(tenantId: string, computerId: string): boolean {
  return rt().maintenance.has(key(tenantId, computerId));
}

// ---------------------------------------------------------------------------------------------------------------
// Awake, idle, Asleep

async function setComputer(tenantId: string, id: string, v: Partial<Computer>) {
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(computers)
      .set({ ...v, updatedAt: new Date() })
      .where(and(eq(computers.tenantId, tenantId), eq(computers.id, id))),
  );
}

async function egressDelete(ip: string) {
  await deskEgress("DELETE", "/__desk", { ip }).catch(() => null);
}

/** Remove a computer's desktop (Offline); its home volume stays. Only if the desktop is still that container. */
export async function putToSleep(tenantId: string, computerId: string, containerId: string) {
  await deskRunner()
    .stop(containerId)
    .catch(() => {});
  const [s] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select({ id: computerSessions.id, ip: computerSessions.deskIp })
      .from(computerSessions)
      .where(
        and(
          eq(computerSessions.tenantId, tenantId),
          eq(computerSessions.computerId, computerId),
          eq(computerSessions.containerId, containerId),
        ),
      )
      .limit(1),
  );
  if (s?.ip) await egressDelete(s.ip);
  if (s) await setSessionFiles(tenantId, s.id);
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(computers)
      .set({ status: "stopped", containerId: null, doing: null, updatedAt: new Date() })
      .where(
        and(eq(computers.tenantId, tenantId), eq(computers.id, computerId), eq(computers.containerId, containerId)),
      ),
  );
}

async function setSessionFiles(tenantId: string, sessionId: string) {
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(computerSessions)
      .set({ filesUntil: null, containerId: null })
      .where(and(eq(computerSessions.tenantId, tenantId), eq(computerSessions.id, sessionId))),
  );
}

/** Desktops idle longer than the idle time go Offline. Returns how many. */
export async function sweepIdle(now = Date.now()): Promise<number> {
  const lim = runtimeLimits();
  let n = 0;
  for (const d of await liveDesks()) {
    if (d.status !== "idle") continue;
    if (now - d.updatedAt.getTime() < lim.idleMinutes * 60_000) continue;
    await putToSleep(d.tenantId, d.id, d.containerId).catch(() => {});
    n++;
  }
  return n;
}

// ---------------------------------------------------------------------------------------------------------------
// The queue

/** Where a queued session stands: 1 = next. */
export async function queuePosition(tenantId: string, sessionId: string): Promise<number | null> {
  const r = await db().execute<{ tenant_id: string; id: string }>(sql`select * from queued_computer_sessions(500)`);
  const i = r.rows.findIndex((x) => x.tenant_id === tenantId && x.id === sessionId);
  return i < 0 ? null : i + 1;
}

/** A computer has a task on it (anything but queued, finished or held for files). */
export async function computerBusy(tenantId: string, computerId: string, ignore?: string): Promise<boolean> {
  if (inMaintenance(tenantId, computerId)) return true;
  const { ACTIVE } = await import("./computer-sessions");
  const rows = await withTenant(db(), tenantId, (tx) =>
    tx
      .select({ id: computerSessions.id, status: computerSessions.status })
      .from(computerSessions)
      .where(
        and(
          eq(computerSessions.tenantId, tenantId),
          eq(computerSessions.computerId, computerId),
          inArray(computerSessions.status, ACTIVE),
        ),
      ),
  );
  return rows.some((r) => r.status !== "queued" && r.id !== ignore);
}

/**
 * Start the queued tasks that can start now, oldest first: one whose bot computer is busy, or whose workspace runs its
 * plan's desktops at once, waits without holding up the others; when the server has no free slot, nothing more starts
 * this round. (Before 18 Dec 2026 a workspace at its plan's limit stopped the whole queue for everyone.)
 */
export async function dispatchQueued(): Promise<number> {
  if (!runsHere("computers")) return 0;
  const q = await db().execute<{ tenant_id: string; id: string; computer_id: string; bot_id: string }>(
    sql`select * from queued_computer_sessions(50)`,
  );
  const sessions = await import("./computer-sessions");
  let started = 0;
  const seen = new Set<string>();
  // A workspace at its plan's desktops at once waits for one of its own; the others keep their turn.
  const atPlanLimit = new Set<string>();
  for (const row of q.rows) {
    const k = key(row.tenant_id, row.computer_id);
    if (seen.has(k) || atPlanLimit.has(row.tenant_id)) continue;
    seen.add(k);
    if (await computerBusy(row.tenant_id, row.computer_id)) continue;
    const slot = await claimSlotFor(row.tenant_id, row.computer_id);
    if (!slot.ok && slot.reason === "plan") {
      atPlanLimit.add(row.tenant_id);
      continue;
    }
    if (!slot.ok && slot.reason === "starting") continue;
    if (!slot.ok) break;
    const ok = await sessions.launchQueued(row.tenant_id, row.id).catch((e) => {
      tenantLogger(row.tenant_id).warn("queued computer task did not start", {
        target_id: row.id,
        error: (e as Error).message,
      });
      return false;
    });
    if (ok) started++;
    else releaseSlot(row.tenant_id, row.computer_id);
  }
  return started;
}

let kickPending = false;
/** Something freed a computer: look at the queue soon (coalesced). */
export function kickQueue() {
  if (kickPending) return;
  kickPending = true;
  setTimeout(() => {
    kickPending = false;
    void dispatchQueued().catch(() => {});
  }, 200).unref?.();
}

// ---------------------------------------------------------------------------------------------------------------
// Snapshots, Reset, Update

/** Keep the newest n; returns [kept, dropped]. */
export function trimSnapshots(list: ComputerSnapshot[], n: number): [ComputerSnapshot[], ComputerSnapshot[]] {
  const sorted = [...list].sort((a, b) => b.at.localeCompare(a.at));
  return [sorted.slice(0, n), sorted.slice(n)];
}

/** An automatic snapshot is due: none yet, or the newest is older than the minimum gap. */
export function snapshotDue(list: ComputerSnapshot[], minMinutes: number, now = Date.now()): boolean {
  const newest = trimSnapshots(list, 1)[0][0];
  return !newest || now - Date.parse(newest.at) >= minMinutes * 60_000;
}

async function loadComputer(tenantId: string, id: string): Promise<Computer | null> {
  const [c] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(computers)
      .where(and(eq(computers.tenantId, tenantId), eq(computers.id, id))),
  );
  return c ?? null;
}

/** Snapshot the home of a running desktop into the workspace's storage; keeps the last few. */
export async function takeSnapshot(
  tenantId: string,
  computerId: string,
  containerId: string,
  sessionId: string | null,
): Promise<ComputerSnapshot | null> {
  const lim = runtimeLimits();
  const c = await loadComputer(tenantId, computerId);
  if (!c) return null;
  const snapId = crypto.randomUUID();
  const k = `${tenantPrefix(tenantId)}/computers/${computerId}/snapshots/${snapId}/home.tar.gz`;
  const path = await files().localPath(tenantId, k);
  const out = createWriteStream(path);
  let bytes = 0;
  try {
    bytes = await deskRunner().homeSnapshot(containerId, async (chunk) => {
      if (!out.write(chunk)) await new Promise((r) => out.once("drain", r));
    });
    await new Promise<void>((resolve, reject) => out.end((e?: Error | null) => (e ? reject(e) : resolve())));
  } catch (e) {
    out.destroy();
    await files()
      .delete(tenantId, k)
      .catch(() => {});
    throw e;
  }
  const snap: ComputerSnapshot = { key: k, bytes, at: new Date().toISOString(), sessionId };
  const [kept, dropped] = trimSnapshots([snap, ...(c.snapshots ?? [])], lim.snapshotsKept);
  await setComputer(tenantId, computerId, { snapshots: kept });
  for (const d of dropped)
    await files()
      .delete(tenantId, d.key)
      .catch(() => {});
  return snap;
}

/** After a task: a snapshot if it succeeded and one is due, and the home's size. Never throws. */
export async function afterTask(
  tenantId: string,
  computerId: string,
  containerId: string,
  sessionId: string,
  succeeded: boolean,
) {
  const log = tenantLogger(tenantId);
  const lim = runtimeLimits();
  try {
    const size = await deskRunner().homeSize(containerId);
    await setComputer(tenantId, computerId, { homeBytes: size });
    const c = await loadComputer(tenantId, computerId);
    // A home past its cap is not snapshotted (the snapshot to go back to is the last one under it).
    if (succeeded && c && !homeOverCap(size, lim.homeCapBytes) && snapshotDue(c.snapshots, lim.snapshotMinMinutes))
      await takeSnapshot(tenantId, computerId, containerId, sessionId);
  } catch (e) {
    log.warn("computer snapshot not taken", { target_id: sessionId, error: (e as Error).message });
  }
}

/** The bot's computer for the maintenance actions: it exists, nothing runs on it, and this person may change it. */
async function forMaintenance(ctx: TenantContext, botId: string) {
  requireAdmin(ctx);
  assertRunsHere("computers");
  const c = await findBotComputer(ctx.tenantId, botId);
  if (!c) throw new HttpError(404, "This bot has no computer yet: it gets one with its first task", "no_computer");
  if (await computerBusy(ctx.tenantId, c.id))
    throw new HttpError(409, "The computer is working on a task: stop it first", "busy");
  return c;
}

/**
 * Run fn on a desktop started only for it (no screen, no browser, the home volume mounted): the computer's own
 * desktop, if up, goes first. Takes a server slot like a task.
 */
async function withMaintenanceDesk<T>(ctx: TenantContext, c: Computer, fn: (containerId: string) => Promise<T>) {
  const k = key(ctx.tenantId, c.id);
  if (rt().maintenance.has(k)) throw new HttpError(409, "The computer is already being changed", "busy");
  await takeSlot(ctx.tenantId, c.id);
  rt().maintenance.add(k);
  let containerId: string | null = null;
  try {
    if (c.containerId) await putToSleep(ctx.tenantId, c.id, c.containerId);
    const vol = homeVolume(ctx.tenantId, c.id);
    await deskRunner().ensureHome(ctx.tenantId, vol, await homeCapFor(ctx.tenantId, runtimeLimits().homeCapBytes));
    const started = await deskRunner().start({
      tenantId: ctx.tenantId,
      computerId: c.id,
      name: c.name,
      home: { volume: vol, profile: false },
      maintenance: true,
    });
    containerId = started.containerId;
    const out = await fn(containerId);
    await setComputer(ctx.tenantId, c.id, { homeBytes: await deskRunner().homeSize(containerId), lastError: null });
    return out;
  } finally {
    if (containerId)
      await deskRunner()
        .stop(containerId)
        .catch(() => {});
    rt().maintenance.delete(k);
    releaseSlot(ctx.tenantId, c.id);
    kickQueue();
  }
}

async function audit(ctx: TenantContext, action: string, id: string, detail: Record<string, unknown>) {
  await withTenant(db(), ctx.tenantId, (tx) =>
    logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action,
      targetType: "computer",
      targetId: id,
      detail,
    }),
  );
}

/** "Reset computer — Restores your last snapshot. Recent changes may be lost." */
export async function resetComputer(ctx: TenantContext, botId: string) {
  const c = await forMaintenance(ctx, botId);
  const snap = trimSnapshots(c.snapshots ?? [], 1)[0][0];
  if (!snap)
    throw new HttpError(
      409,
      "There is no snapshot yet: one is taken after the computer finishes a task",
      "no_snapshot",
    );
  const path = await files().localPath(ctx.tenantId, snap.key);
  await withMaintenanceDesk(ctx, c, (cid) => deskRunner().homeRestore(cid, createReadStream(path)));
  await audit(ctx, "computer.reset", c.id, { bot: botId, snapshot: snap.at });
  return computerInfo(ctx, botId);
}

/** "Update computer — Installed apps are removed. Files and logins stay." The next task gets the current image. */
export async function updateComputer(ctx: TenantContext, botId: string) {
  const c = await forMaintenance(ctx, botId);
  await withMaintenanceDesk(ctx, c, (cid) => deskRunner().homeCleanApps(cid));
  await audit(ctx, "computer.update", c.id, { bot: botId, image: process.env.DESK_IMAGE ?? "inferazo/desk:latest" });
  return computerInfo(ctx, botId);
}

// ---------------------------------------------------------------------------------------------------------------
// What the bot's settings page shows

export type Presence = "online" | "offline" | "waking";

export const PRESENCE_LABEL: Record<Presence, string> = { online: "Awake", offline: "Asleep", waking: "Waking up…" };

/** Awake while a desktop is up (a task, idle time, files kept), Waking up while one starts, else Asleep (Grok Bot's words). */
export function presenceOf(computerStatus: string | null | undefined, sessionStatus?: string | null): Presence {
  if (sessionStatus === "starting" || computerStatus === "starting") return "waking";
  if (computerStatus && ["running", "idle", "holding"].includes(computerStatus)) return "online";
  return "offline";
}

export async function computerInfo(ctx: TenantContext, botId: string) {
  const lim = runtimeLimits();
  const here = runsHere("computers");
  const c = here ? await findBotComputer(ctx.tenantId, botId) : null;
  const [s] = c
    ? await withTenant(db(), ctx.tenantId, (tx) =>
        tx
          .select({ id: computerSessions.id, status: computerSessions.status })
          .from(computerSessions)
          .where(and(eq(computerSessions.tenantId, ctx.tenantId), eq(computerSessions.computerId, c.id)))
          .orderBy(sql`${computerSessions.createdAt} desc`)
          .limit(1),
      )
    : [];
  const presence = presenceOf(c?.status, s?.status);
  const busy = c ? await computerBusy(ctx.tenantId, c.id) : false;
  const snaps = trimSnapshots(c?.snapshots ?? [], lim.snapshotsKept)[0];
  return {
    runsHere: here,
    exists: !!c,
    computerId: c?.id ?? null,
    presence,
    label: PRESENCE_LABEL[presence],
    busy,
    homeBytes: c?.homeBytes ?? null,
    homeCapBytes: lim.homeCapBytes || null,
    homeFull: homeOverCap(c?.homeBytes, lim.homeCapBytes),
    snapshots: snaps.map((x) => ({ at: x.at, bytes: x.bytes })),
    lastUsedAt: c?.lastUsedAt ?? null,
    /** Inferazo Cloud: the browser profile is not kept (no saved logins); files are. */
    keepsLogins: !saas(),
    limits: {
      minutes: Math.round(lim.seconds / 60),
      maxSteps: lim.maxSteps,
      idleMinutes: lim.idleMinutes,
      staleDays: lim.staleDays,
      maxRunning: lim.maxRunning,
    },
    canChange: isAdmin(ctx) && here && !!c && !busy,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Clean-up: bot computers unused for staleDays (Inferazo Cloud: 14) go with their home and snapshots

export async function sweepStale(): Promise<number> {
  const lim = runtimeLimits();
  if (!(lim.staleDays > 0)) return 0;
  const r = await db().execute<{ tenant_id: string; id: string }>(
    sql`select * from stale_bot_computers(${lim.staleDays})`,
  );
  let n = 0;
  for (const row of r.rows) {
    const c = await loadComputer(row.tenant_id, row.id);
    if (!c || c.containerId) continue;
    if (await computerBusy(row.tenant_id, row.id)) continue;
    await deskRunner()
      .removeHome(homeVolume(row.tenant_id, row.id))
      .catch(() => {});
    for (const s of c.snapshots ?? [])
      await files()
        .delete(row.tenant_id, s.key)
        .catch(() => {});
    const conn = await connectorOf(row.tenant_id, row.id);
    await withTenant(db(), row.tenant_id, async (tx) => {
      if (conn) {
        await tx
          .delete(gatewayScopes)
          .where(and(eq(gatewayScopes.tenantId, row.tenant_id), eq(gatewayScopes.connectorId, conn.id)));
        await tx.delete(connectors).where(and(eq(connectors.tenantId, row.tenant_id), eq(connectors.id, conn.id)));
      }
      await tx.delete(computers).where(and(eq(computers.tenantId, row.tenant_id), eq(computers.id, row.id)));
      await logActivity(tx, {
        tenantId: row.tenant_id,
        actorId: null,
        actorEmail: "Computer clean-up",
        action: "computer.removed_unused",
        targetType: "computer",
        targetId: row.id,
        detail: { days: lim.staleDays, bot: c.botId },
      });
    });
    n++;
  }
  return n;
}

/** The loop (instrumentation.ts): idle desktops go Offline, queued tasks start, unused computers are cleaned up. */
export function startComputerLoop() {
  const s = rt();
  if (s.timer || process.env.COMPUTER_LOOP === "0" || !runsHere("computers")) return;
  let busy = false;
  s.timer = setInterval(
    () => {
      if (busy) return;
      busy = true;
      (async () => {
        await sweepIdle().catch(() => 0);
        await dispatchQueued().catch(() => 0);
        if (Date.now() - s.lastStaleSweep > 3_600_000) {
          s.lastStaleSweep = Date.now();
          await sweepStale().catch(() => 0);
        }
      })().finally(() => {
        busy = false;
      });
    },
    Number(process.env.COMPUTER_LOOP_MS ?? 15_000),
  );
  s.timer.unref?.();
}
