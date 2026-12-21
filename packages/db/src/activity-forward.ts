/**
 * Forwarding the activity log to a security log system. Each workspace has a cursor (the last sequence number sent);
 * the worker sends the rows after it in batches, in order. A failed batch is retried with exponential back-off
 * (30 s, 1 min, 2 min, ... capped at 1 hour); after MAX_ATTEMPTS failures it is counted as dead letters and skipped,
 * so one bad batch never stops the log from flowing. Rows stay in the activity log either way (and can be exported).
 */
import type { SiemEvent, SiemTarget } from "@inferazo/core";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { activityForwardState, activityLog } from "./app-schema";
import { type Db, type Tx, withTenant } from "./client";

export type ActivityRow = typeof activityLog.$inferSelect;
export type Labeller = (action: string, detail: Record<string, unknown>) => { label: string; details: string[] };

/** Saved in feature_settings (feature "activity"); the webhook's signing secret is sealed beside it. */
export interface ForwardConfig {
  forwardEnabled?: boolean;
  kind?: "syslog" | "webhook";
  host?: string;
  port?: number;
  transport?: "tls" | "udp";
  facility?: number;
  hostname?: string;
  caPem?: string;
  url?: string;
}

/** Where forwarding goes (null = not set up). The caller checks the host is allowed (public only in the trial). */
export function siemTargetFrom(
  cfg: ForwardConfig,
  secrets: Record<string, string> | null,
  defaultHostname: string,
): { target: SiemTarget; host: string } | null {
  if (cfg.kind === "webhook") {
    if (!cfg.url || !secrets?.webhookSecret) return null;
    return {
      target: { kind: "webhook", url: cfg.url, secret: secrets.webhookSecret },
      host: new URL(cfg.url).hostname.replace(/^\[|\]$/g, ""),
    };
  }
  if (cfg.kind === "syslog") {
    if (!cfg.host || !cfg.port) return null;
    return {
      target: {
        kind: "syslog",
        host: cfg.host,
        port: cfg.port,
        transport: cfg.transport === "udp" ? "udp" : "tls",
        caPem: cfg.caPem || undefined,
        facility: cfg.facility ?? undefined,
        hostname: cfg.hostname || defaultHostname,
      },
      host: cfg.host,
    };
  }
  return null;
}

export const FORWARD_MAX_ATTEMPTS = 10;
export const FORWARD_BATCH = 500;

export function backoffMs(attempts: number): number {
  return Math.min(30_000 * 2 ** Math.max(0, attempts - 1), 60 * 60 * 1000);
}

export function toSiemEvent(r: ActivityRow, labeller: Labeller): SiemEvent {
  const { label, details } = labeller(r.action, r.detail ?? {});
  return {
    id: r.id,
    seq: Number(r.seq),
    hash: r.hash,
    prevHash: r.prevHash,
    time: new Date(r.createdAt).toISOString(),
    tenantId: r.tenantId,
    actorId: r.actorId,
    actorEmail: r.actorEmail,
    action: r.action,
    label,
    details,
    detail: r.detail ?? {},
    targetType: r.targetType,
    targetId: r.targetId,
    model: r.model,
    promptTokens: r.promptTokens,
    completionTokens: r.completionTokens,
    costUsd: r.costUsd === null || r.costUsd === undefined ? null : Number(r.costUsd),
    promptText: r.promptText,
  };
}

/** Rows after a sequence number, oldest first (keyset paging; used by forwarding and the streamed export). */
export async function activityAfter(tx: Tx, tenantId: string, afterSeq: number, limit: number): Promise<ActivityRow[]> {
  return tx
    .select()
    .from(activityLog)
    .where(and(eq(activityLog.tenantId, tenantId), gt(activityLog.seq, afterSeq)))
    .orderBy(asc(activityLog.seq))
    .limit(limit);
}

/** The last sequence number written for this tenant (0 when none). Reads activity_log, not the chain head. */
export async function lastActivitySeq(tx: Tx, tenantId: string): Promise<number> {
  const [r] = await tx
    .select({ s: sql<string | null>`max(${activityLog.seq})` })
    .from(activityLog)
    .where(eq(activityLog.tenantId, tenantId));
  return Number(r?.s ?? 0);
}

export async function getForwardState(tx: Tx, tenantId: string) {
  const [s] = await tx.select().from(activityForwardState).where(eq(activityForwardState.tenantId, tenantId));
  return s ?? null;
}

/**
 * Turning forwarding on (or changing where it goes) starts from now: the cursor moves to the newest row, so the
 * whole history is not replayed into the new destination (an export covers the past). Retries and errors reset.
 */
export async function resetForwardCursor(tx: Tx, tenantId: string): Promise<void> {
  const cursor = await lastActivitySeq(tx, tenantId);
  await tx
    .insert(activityForwardState)
    .values({ tenantId, cursorSeq: cursor })
    .onConflictDoUpdate({
      target: activityForwardState.tenantId,
      set: { cursorSeq: cursor, attempts: 0, nextAttemptAt: null, updatedAt: new Date() },
    });
}

export interface ForwardResult {
  sent: number;
  failed?: string;
  deadLettered?: number;
}

/**
 * Send one batch for one tenant and move its cursor. The send happens outside any transaction (a slow SIEM must not
 * hold the chain lock); the cursor update is checked against the cursor read, so two workers never both advance it.
 */
export async function forwardTenantBatch(
  db: Db,
  tenantId: string,
  o: {
    target: SiemTarget;
    labeller: Labeller;
    send: (t: SiemTarget, events: SiemEvent[]) => Promise<void>;
    batch?: number;
    maxAttempts?: number;
  },
): Promise<ForwardResult> {
  const { state, rows } = await withTenant(db, tenantId, async (tx) => {
    const state = await getForwardState(tx, tenantId);
    if (!state) return { state: null, rows: [] as ActivityRow[] };
    return { state, rows: await activityAfter(tx, tenantId, Number(state.cursorSeq), o.batch ?? FORWARD_BATCH) };
  });
  if (!state || rows.length === 0) return { sent: 0 };
  const lastSeq = Number(rows[rows.length - 1]!.seq);
  const from = Number(state.cursorSeq);
  try {
    await o.send(
      o.target,
      rows.map((r) => toSiemEvent(r, o.labeller)),
    );
  } catch (e) {
    const msg = (e as Error).message.slice(0, 500);
    const attempts = state.attempts + 1;
    const dead = attempts >= (o.maxAttempts ?? FORWARD_MAX_ATTEMPTS);
    await withTenant(db, tenantId, (tx) =>
      tx
        .update(activityForwardState)
        .set(
          dead
            ? {
                cursorSeq: lastSeq,
                attempts: 0,
                nextAttemptAt: null,
                deadLetterCount: sql`${activityForwardState.deadLetterCount} + ${rows.length}`,
                lastError: msg,
                lastErrorAt: new Date(),
                updatedAt: new Date(),
              }
            : {
                attempts,
                nextAttemptAt: new Date(Date.now() + backoffMs(attempts)),
                lastError: msg,
                lastErrorAt: new Date(),
                updatedAt: new Date(),
              },
        )
        .where(and(eq(activityForwardState.tenantId, tenantId), eq(activityForwardState.cursorSeq, from))),
    );
    return { sent: 0, failed: msg, deadLettered: dead ? rows.length : 0 };
  }
  await withTenant(db, tenantId, (tx) =>
    tx
      .update(activityForwardState)
      .set({
        cursorSeq: lastSeq,
        attempts: 0,
        nextAttemptAt: null,
        lastSuccessAt: new Date(),
        sentCount: sql`${activityForwardState.sentCount} + ${rows.length}`,
        updatedAt: new Date(),
      })
      .where(and(eq(activityForwardState.tenantId, tenantId), eq(activityForwardState.cursorSeq, from))),
  );
  return { sent: rows.length };
}

/** Tenants with rows waiting to be forwarded (any tenant; a SECURITY DEFINER function returning ids only). */
export async function dueActivityForwards(db: Db): Promise<string[]> {
  const r = await db.execute<{ tenant_id: string }>(sql`select tenant_id from due_activity_forwards()`);
  return r.rows.map((x) => x.tenant_id);
}

export interface PurgeResult {
  tenantId: string;
  rows: number;
  throughSeq: number;
  retentionDays: number;
}

/** The nightly retention purge (all tenants). Writes an activity.purged row in each tenant it removed rows from. */
export async function purgeActivityLog(db: Db): Promise<PurgeResult[]> {
  const r = await db.execute<{ purged_tenant: string; rows_purged: string; through_seq: string; keep_days: number }>(
    sql`select * from purge_activity_log()`,
  );
  return r.rows.map((x) => ({
    tenantId: x.purged_tenant,
    rows: Number(x.rows_purged),
    throughSeq: Number(x.through_seq),
    retentionDays: Number(x.keep_days),
  }));
}

export interface VerifyResult {
  ok: boolean;
  checked: number;
  firstSeq: number | null;
  lastSeq: number | null;
  badSeq: number | null;
  problem: "missing" | "unlinked" | "changed" | "missing_end" | null;
}

/** Walk this tenant's chain (inside withTenant: the function reads app.tenant_id). */
export async function verifyActivityLog(tx: Tx): Promise<VerifyResult> {
  const r = await tx.execute<{
    ok: boolean;
    checked: string;
    first_seq: string | null;
    last_seq: string | null;
    bad_seq: string | null;
    problem: VerifyResult["problem"];
  }>(sql`select * from verify_activity_log()`);
  const x = r.rows[0]!;
  const n = (v: string | null) => (v === null || v === undefined ? null : Number(v));
  return {
    ok: x.ok,
    checked: Number(x.checked),
    firstSeq: n(x.first_seq),
    lastSeq: n(x.last_seq),
    badSeq: n(x.bad_seq),
    problem: x.problem ?? null,
  };
}
