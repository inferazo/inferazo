/**
 * This computer, the web side (packages/bots/src/this-computer-tool.ts has the whole story): a bot's request to open
 * a file or run a command on the person's own computer waits here until that person's desktop app (signed in with
 * its Inferazo Connect device token, apps/desktop) long-polls for it, shows the approval card and answers.
 *
 * Requests live in this process's memory: they last WAIT_MS at most and the worker gives up after that anyway, so a
 * restart loses only requests nobody has answered yet (the bot is told the person did not answer). Every request and
 * answer is in the activity log (this_computer.requested / .approved / .denied / .expired), with the command or the
 * chosen file's name, never the output or the file's text.
 *
 * Only the desktop of the person the request is for gets it: the device must be theirs, in this workspace, with the
 * switch on (the app says so in every poll, and sends nothing while it is off).
 */
import { timingSafeEqual } from "node:crypto";
import { internalThisComputerToken, MAX_COMMAND } from "@inferazo/bots/this-computer-tool";
import { loadConfig } from "@inferazo/core";
import { botRuns, bots, logActivity, member, user, withTenant } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { deviceFromToken } from "./connect";
import { HttpError } from "./http";
import { db } from "./services";

export const WAIT_MS = 180_000;
export const POLL_MS = 25_000;
/** A desktop that polled within this long counts as open. */
export const ONLINE_MS = 60_000;

export interface Ask {
  id: string;
  tenantId: string;
  userId: string;
  botId: string;
  runId: string | null;
  botName: string;
  person: string;
  kind: "open_file" | "run";
  command: string | null;
  cwd: string | null;
  reason: string;
  createdAt: number;
  expiresAt: number;
  status: "waiting" | "sent" | "approved" | "denied" | "expired" | "failed";
  deviceId?: string;
  result?: Record<string, unknown>;
  error?: string;
  why?: string;
}

interface Presence {
  tenantId: string;
  userId: string;
  deviceId: string;
  enabled: boolean;
  seenAt: number;
}

export interface Hub {
  asks: Map<string, Ask>;
  presence: Map<string, Presence>;
  waiters: Map<string, Set<() => void>>;
}

const g = globalThis as unknown as { __izThisComputer?: Hub };
export function hub(): Hub {
  g.__izThisComputer ??= { asks: new Map(), presence: new Map(), waiters: new Map() };
  return g.__izThisComputer;
}

const personKey = (tenantId: string, userId: string) => `${tenantId}:${userId}`;

/** Pure: is a desktop of this person (or of anyone in the workspace, without userId) open with the switch on. */
export function online(h: Hub, tenantId: string, userId: string | null, now = Date.now()): boolean {
  for (const p of h.presence.values())
    if (p.tenantId === tenantId && (!userId || p.userId === userId) && p.enabled && now - p.seenAt < ONLINE_MS)
      return true;
  return false;
}

/** Pure: expire what is past its time; drop finished asks after 10 minutes. */
export function sweep(h: Hub, now = Date.now()): Ask[] {
  const expired: Ask[] = [];
  for (const [id, a] of h.asks) {
    if ((a.status === "waiting" || a.status === "sent") && now >= a.expiresAt) {
      a.status = "expired";
      expired.push(a);
    }
    if (now - a.createdAt > WAIT_MS + 600_000) h.asks.delete(id);
  }
  return expired;
}

/** Pure: what the desktop gets for one ask (approval.rs Request). */
export function forDesktop(a: Ask) {
  return {
    id: a.id,
    kind: a.kind,
    bot: a.botName,
    person: a.person,
    reason: a.reason,
    command: a.command,
    cwd: a.cwd,
    expiresAt: a.expiresAt,
  };
}

/** Pure: the asks a person's desktop should show now (waiting ones, and ones sent before that nobody answered). */
export function pendingFor(h: Hub, tenantId: string, userId: string, now = Date.now()): Ask[] {
  return [...h.asks.values()].filter(
    (a) =>
      a.tenantId === tenantId &&
      a.userId === userId &&
      (a.status === "waiting" || a.status === "sent") &&
      a.expiresAt > now,
  );
}

function wake(h: Hub, key: string) {
  for (const w of h.waiters.get(key) ?? []) w();
}

export function checkInternalToken(header: string | null): boolean {
  const want = Buffer.from(`Bearer ${internalThisComputerToken(loadConfig().appSecret)}`);
  const got = Buffer.from(header ?? "");
  return got.length === want.length && timingSafeEqual(got, want);
}

async function audit(a: Ask, action: string, extra: Record<string, unknown> = {}) {
  try {
    await withTenant(db(), a.tenantId, (tx) =>
      logActivity(tx, {
        tenantId: a.tenantId,
        actorId: a.userId,
        action,
        targetType: "bot",
        targetId: a.botId,
        detail: {
          request: a.id,
          kind: a.kind,
          ...(a.command ? { command: a.command } : {}),
          ...(a.cwd ? { cwd: a.cwd } : {}),
          ...(a.reason ? { reason: a.reason } : {}),
          ...(a.deviceId ? { device: a.deviceId } : {}),
          ...extra,
        },
      }),
    );
  } catch {
    // The request still goes on; the activity log is best effort here (the desktop keeps its own log too).
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The worker's internal API

export async function createAsk(b: Record<string, unknown>): Promise<{ id: string }> {
  const h = hub();
  for (const a of sweep(h)) await audit(a, "this_computer.expired");
  const tenantId = String(b.tenantId ?? "");
  const botId = String(b.botId ?? "");
  const runId = b.runId ? String(b.runId) : null;
  const actor = String(b.actor ?? "");
  const kind = b.kind === "run" ? "run" : b.kind === "open_file" ? "open_file" : null;
  if (!tenantId || !botId || !kind) throw new HttpError(400, "tenantId, botId and kind are needed");
  const command = kind === "run" ? String(b.command ?? "").trim() : null;
  if (kind === "run" && (!command || command.length > MAX_COMMAND || command.includes("\0")))
    throw new HttpError(400, "That command cannot be sent");
  const cwd = kind === "run" && b.cwd ? String(b.cwd).trim().slice(0, 500) : null;

  const found = await withTenant(db(), tenantId, async (tx) => {
    const [bot] = await tx
      .select({ name: bots.name })
      .from(bots)
      .where(and(eq(bots.tenantId, tenantId), eq(bots.id, botId)));
    const [run] = runId
      ? await tx
          .select({ createdBy: botRuns.createdBy })
          .from(botRuns)
          .where(and(eq(botRuns.tenantId, tenantId), eq(botRuns.id, runId)))
      : [];
    return { bot, run };
  });
  if (!found.bot) throw new HttpError(404, "No such bot");
  // Whose computer: the person who approved the call, else who wrote to the bot. Never the bot's maker by default.
  const userId = actor.startsWith("user:") ? actor.slice(5) : (found.run?.createdBy ?? null);
  if (!userId) throw new HttpError(409, "Nobody asked for this, so there is no one's computer to ask", "no_person");
  const [m] = await db()
    .select({ email: user.email, name: user.name })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(and(eq(member.organizationId, tenantId), eq(member.userId, userId)));
  if (!m) throw new HttpError(409, "That person is not in this workspace", "no_person");
  if (!online(h, tenantId, userId))
    throw new HttpError(
      409,
      "Their desktop app is not open with This computer switched on (Inferazo desktop app → Desktop Settings)",
      "not_online",
    );
  const now = Date.now();
  const a: Ask = {
    id: crypto.randomUUID(),
    tenantId,
    userId,
    botId,
    runId,
    botName: found.bot.name,
    person: m.name || m.email,
    kind,
    command,
    cwd,
    reason: String(b.reason ?? "")
      .trim()
      .slice(0, 300),
    createdAt: now,
    expiresAt: now + WAIT_MS,
    status: "waiting",
  };
  h.asks.set(a.id, a);
  await audit(a, "this_computer.requested");
  wake(h, personKey(tenantId, userId));
  return { id: a.id };
}

export async function askStatus(tenantId: string, id: string) {
  const h = hub();
  for (const a of sweep(h)) await audit(a, "this_computer.expired");
  const a = h.asks.get(id);
  if (!a || a.tenantId !== tenantId) throw new HttpError(404, "No such request");
  return { status: a.status, result: a.result, error: a.error, reason: a.why };
}

export function anyOnline(tenantId: string) {
  return { available: online(hub(), tenantId, null) };
}

// ---------------------------------------------------------------------------------------------------------------
// The desktop app (Bearer <device token>)

export async function pollDesktop(
  header: string | null,
  body: { enabled?: unknown },
  wait = POLL_MS,
): Promise<{ requests: ReturnType<typeof forDesktop>[] }> {
  const d = await deviceFromToken(header);
  const h = hub();
  const enabled = body.enabled === true;
  h.presence.set(d.id, { tenantId: d.tenantId, userId: d.userId, deviceId: d.id, enabled, seenAt: Date.now() });
  if (!enabled) return { requests: [] };
  const key = personKey(d.tenantId, d.userId);
  const take = () => {
    const list = pendingFor(h, d.tenantId, d.userId);
    for (const a of list) {
      a.status = "sent";
      a.deviceId = d.id;
    }
    return list.map(forDesktop);
  };
  let out = take();
  if (!out.length && wait > 0) {
    await new Promise<void>((resolve) => {
      const set = h.waiters.get(key) ?? new Set();
      h.waiters.set(key, set);
      const done = () => {
        clearTimeout(t);
        set.delete(done);
        resolve();
      };
      const t = setTimeout(done, wait);
      set.add(done);
    });
    out = take();
  }
  // Still here: keep the presence fresh after the wait.
  const p = h.presence.get(d.id);
  if (p) p.seenAt = Date.now();
  return { requests: out };
}

export async function answerDesktop(header: string | null, id: string, body: Record<string, unknown>) {
  const d = await deviceFromToken(header);
  const h = hub();
  const a = h.asks.get(id);
  if (!a || a.tenantId !== d.tenantId || a.userId !== d.userId) throw new HttpError(404, "No such request");
  if (a.status !== "waiting" && a.status !== "sent") return { ok: true, status: a.status };
  a.deviceId = d.id;
  const decision = body.decision;
  if (decision === "approved") {
    if (typeof body.error === "string") {
      a.status = "failed";
      a.error = body.error.slice(0, 500);
      await audit(a, "this_computer.approved", { error: a.error });
    } else {
      a.status = "approved";
      a.result = cleanResult(body.result);
      await audit(a, "this_computer.approved", {
        ...(a.kind === "run"
          ? { exitCode: a.result.exitCode ?? null, timedOut: a.result.timedOut === true }
          : { file: a.result.name ?? null, bytes: a.result.bytes ?? null }),
      });
    }
  } else if (decision === "expired") {
    a.status = "expired";
    await audit(a, "this_computer.expired");
  } else {
    a.status = "denied";
    a.why = typeof body.reason === "string" ? body.reason.slice(0, 200) : undefined;
    await audit(a, "this_computer.denied", a.why ? { why: a.why } : {});
  }
  return { ok: true, status: a.status };
}

/** Pure: keep only the expected fields, capped (64 KB output, 256 KB file text). */
export function cleanResult(r: unknown): Record<string, unknown> {
  const o = (r && typeof r === "object" ? r : {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof o.exitCode === "number" || o.exitCode === null) out.exitCode = o.exitCode;
  if (typeof o.timedOut === "boolean") out.timedOut = o.timedOut;
  if (typeof o.output === "string") out.output = o.output.slice(0, 64 * 1024);
  if (typeof o.truncated === "boolean") out.truncated = o.truncated;
  if (typeof o.name === "string") out.name = o.name.slice(0, 200);
  if (typeof o.bytes === "number") out.bytes = o.bytes;
  if (typeof o.text === "string") out.text = o.text.slice(0, 256 * 1024);
  return out;
}
