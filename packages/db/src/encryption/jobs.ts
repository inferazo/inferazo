import { randomUUID } from "node:crypto";
import {
  isSealed,
  type Keyring,
  type LocalStorage,
  log,
  openField,
  sealedKeyId,
  sealWith,
  searchVector,
  storedPlain,
} from "@inferazo/core";
import { eq, sql } from "drizzle-orm";
import { type Db, withTenant } from "../client";
import { contentEncryption, type EncryptionJob, type EncryptionJobKind } from "../encryption-schema";
import { botJobs } from "../schema";
import { systemScope } from "../spaces";
import { SEALED_COLUMNS } from "./columns";
import { createDataKey, destroyRetiringKeys, forgetKeyring, loadKeyring } from "./keys";

/**
 * The background job that (re-)encrypts a workspace's stored content (docs/security/encryption-at-rest.md):
 *   encrypt     existing data written before encryption was on (the migration), under the active data key
 *   rotate_dek  everything under the new data key, then the old key is destroyed
 *   decrypt     back to plain storage (admin only, and only when the server sets CONTENT_ENCRYPTION_ALLOW_DECRYPT=1)
 *
 * It runs in the worker (job kind "encryption") in slices of a few seconds, saving where it is after every batch in
 * content_encryption.job, so a restarted worker carries on from there (the sweep re-queues a job whose heartbeat
 * stopped). The app keeps running meanwhile: each row is rewritten only if it still holds the value that was read
 * (compare and set), and a final check, made after other processes' key caches have expired, sends the job round
 * again for anything written under a stale key in the meantime.
 */

export interface EncryptionDeps {
  db: Db;
  files?: LocalStorage;
  vectors?: {
    resealPage(
      tenantId: string,
      offset: string | number | null,
      reseal: (kr: Keyring | null, where: string, text: string) => string | null,
    ): Promise<{ next: string | number | null; changed: number; seen: number }>;
    countForTenant(tenantId: string): Promise<number>;
  };
  /** Wait at least this long after the job started before the final check (other processes' key caches). */
  settleMs?: number;
}

const BATCH = 200;
const MAX_PASSES = 3;
/** Files changed this recently may still be being written (a chunked upload): left for the next pass. */
const FILE_QUIET_MS = 60_000;

/** Tables whose primary key is not (tenant_id, id). */
const KEYS: Record<string, string[]> = { page_versions: ["page_id", "version"], doc_versions: ["doc_id", "version"] };
/** Sealed text with a blind search index next to it. */
const INDEXED: Record<string, { col: string; idx: string }> = {
  room_messages: { col: "body", idx: "body_idx" },
  messages: { col: "content", idx: "content_idx" },
};

/** Files opened by path (not through storage get()), never encrypted: see storedPlain() in core storage.ts. */
export const fileStaysPlain = storedPlain;

function tables(): { table: string; cols: { col: string; where: string; kind: "text" | "json" }[] }[] {
  const by = new Map<string, { col: string; where: string; kind: "text" | "json" }[]>();
  for (const c of SEALED_COLUMNS) {
    const [t, col] = c.where.split(".") as [string, string];
    by.set(t, [...(by.get(t) ?? []), { col, where: c.where, kind: c.kind }]);
  }
  return [...by.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([table, cols]) => ({ table, cols }));
}

export function phases(): string[] {
  return [...tables().map((t) => t.table), "files", "vectors", "verify"];
}

/** The text a value should hold after the job (null = leave it), and its plaintext. */
function transform(
  kind: EncryptionJobKind,
  kr: Keyring,
  where: string,
  v: string,
): { next: string | null; plain: string } {
  const sealed = isSealed(v);
  const plain = sealed ? openField(kr, where, v) : v;
  if (kind === "decrypt") return { next: sealed ? plain : null, plain };
  if (!kr.active || v === "") return { next: null, plain };
  if (sealed && sealedKeyId(v) === kr.active.id) return { next: null, plain };
  return { next: sealWith(kr.tenantId, kr.active.id, kr.active.key, where, plain), plain };
}

async function saveJob(db: Db, tenantId: string, job: EncryptionJob, extra: Record<string, unknown> = {}) {
  await withTenant(db, tenantId, (tx) =>
    tx
      .update(contentEncryption)
      .set({ job, updatedAt: new Date(), ...extra })
      .where(eq(contentEncryption.tenantId, tenantId)),
  );
}

async function readJob(db: Db, tenantId: string): Promise<EncryptionJob | null> {
  const [r] = await withTenant(db, tenantId, (tx) =>
    tx.select({ job: contentEncryption.job }).from(contentEncryption).where(eq(contentEncryption.tenantId, tenantId)),
  );
  return r?.job ?? null;
}

export class EncryptionJobError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

/** Decrypting stored content back to plain is allowed only when the server says so (an explicit flag). */
export function decryptAllowed(env: Record<string, string | undefined> = process.env): boolean {
  return env.CONTENT_ENCRYPTION_ALLOW_DECRYPT === "1";
}

/**
 * Start a job (from the admin page, or the hosted service's automatic migration). encrypt turns encryption on;
 * rotate_dek makes a new data key active (the old one stays readable until the job ends); decrypt turns it off.
 */
export async function startEncryptionJob(
  db: Db,
  tenantId: string,
  kind: EncryptionJobKind,
  by: string | null,
  deps: { total?: number } = {},
): Promise<EncryptionJob> {
  const cur = await readJob(db, tenantId);
  if (cur && (cur.status === "queued" || cur.status === "running"))
    throw new EncryptionJobError("A key job is already running for this workspace", "job_running");
  if (kind === "decrypt" && !decryptAllowed())
    throw new EncryptionJobError(
      "Decrypting stored content is switched off on this server. The person who runs it can allow it with CONTENT_ENCRYPTION_ALLOW_DECRYPT=1.",
      "decrypt_not_allowed",
    );
  let fromKeyId: string | null = null;
  await withTenant(db, tenantId, (tx) =>
    tx
      .update(contentEncryption)
      .set({ enabled: kind !== "decrypt", updatedAt: new Date() })
      .where(eq(contentEncryption.tenantId, tenantId)),
  );
  forgetKeyring(tenantId);
  const kr = await loadKeyring(db, tenantId);
  if (kind === "rotate_dek") {
    fromKeyId = kr?.active?.id ?? null;
    await createDataKey(db, tenantId, { replaceActive: true });
  } else if (kind === "encrypt" && !kr?.active) {
    await createDataKey(db, tenantId);
  }
  forgetKeyring(tenantId);
  const job: EncryptionJob = {
    id: randomUUID(),
    kind,
    status: "queued",
    phase: phases()[0]!,
    cursor: {},
    done: 0,
    total: deps.total ?? 0,
    passes: 0,
    startedAt: new Date().toISOString(),
    heartbeatAt: null,
    finishedAt: null,
    error: null,
    by,
    fromKeyId,
  };
  await saveJob(db, tenantId, job, kind === "rotate_dek" ? { dekRotatedAt: new Date() } : {});
  await enqueueEncryptionJob(db, tenantId, job.id);
  return job;
}

export async function enqueueEncryptionJob(db: Db, tenantId: string, jobId: string): Promise<void> {
  await withTenant(db, tenantId, (tx) =>
    tx.insert(botJobs).values({ id: randomUUID(), tenantId, kind: "encryption", refId: jobId }),
  );
}

async function countTotal(deps: EncryptionDeps, tenantId: string): Promise<number> {
  let n = 0;
  await systemScope(() =>
    withTenant(deps.db, tenantId, async (tx) => {
      for (const t of tables()) {
        const r = await tx.execute<{ n: number }>(
          sql`select count(*)::int as n from ${sql.identifier(t.table)} where tenant_id = ${tenantId}`,
        );
        n += r.rows[0]?.n ?? 0;
      }
    }),
  );
  if (deps.files) n += (await deps.files.list(tenantId)).length;
  if (deps.vectors) n += await deps.vectors.countForTenant(tenantId).catch(() => 0);
  return n;
}

/** One batch of one table. Returns how many rows were seen (fewer than BATCH = the table is done). */
async function tableBatch(deps: EncryptionDeps, tenantId: string, job: EncryptionJob, table: string): Promise<number> {
  const t = tables().find((x) => x.table === table)!;
  const keyCols = KEYS[table] ?? ["id"];
  const after = job.cursor[table] as unknown[] | undefined;
  const ix = INDEXED[table];
  return systemScope(() =>
    withTenant(deps.db, tenantId, async (tx) => {
      const kr = await loadKeyring(deps.db, tenantId);
      if (!kr) throw new Error("This workspace's keys are not available (no master key configured?)");
      const keyList = sql.join(
        keyCols.map((c) => sql.identifier(c)),
        sql`, `,
      );
      const colList = sql.join(
        t.cols.map((c) => sql.identifier(c.col)),
        sql`, `,
      );
      const cursorCond = after
        ? sql`and (${keyList}) > (${sql.join(
            after.map((v) => sql`${v}`),
            sql`, `,
          )})`
        : sql``;
      const rows = await tx.execute<Record<string, unknown>>(
        sql`select ${keyList}, ${colList} from ${sql.identifier(table)} where tenant_id = ${tenantId} ${cursorCond}
            order by ${keyList} limit ${BATCH}`,
      );
      for (const r of rows.rows) {
        const sets: ReturnType<typeof sql>[] = [];
        const conds: ReturnType<typeof sql>[] = [];
        for (const c of t.cols) {
          const raw = r[c.col];
          if (raw === null || raw === undefined) continue;
          const text = c.kind === "text" ? String(raw) : isSealed(raw) ? (raw as string) : JSON.stringify(raw);
          const { next, plain } = transform(job.kind, kr, c.where, text);
          if (ix && ix.col === c.col && plain !== "") {
            // The search index follows the text: hashed under the new key, or plain after a decrypt.
            const ixKr = job.kind === "decrypt" ? { ...kr, enabled: false } : kr;
            sets.push(sql`${sql.identifier(ix.idx)} = ${searchVector(ixKr, plain)}::tsvector`);
          }
          if (next === null) {
            if (ix && ix.col === c.col) conds.push(sql`${sql.identifier(c.col)} = ${text}`);
            continue;
          }
          if (c.kind === "text") {
            sets.push(sql`${sql.identifier(c.col)} = ${next}`);
            conds.push(sql`${sql.identifier(c.col)} = ${text}`);
          } else {
            // Sealed JSON is a JSON string; plain JSON is the value itself.
            const val = job.kind === "decrypt" ? next : JSON.stringify(next);
            sets.push(sql`${sql.identifier(c.col)} = ${val}::jsonb`);
            conds.push(sql`${sql.identifier(c.col)} = ${JSON.stringify(raw)}::jsonb`);
          }
        }
        if (!sets.length) continue;
        const keyCond = sql.join(
          keyCols.map((k) => sql`${sql.identifier(k)} = ${r[k] as string}`),
          sql` and `,
        );
        // Compare and set: a row the app changed since it was read is left for the next pass.
        await tx.execute(
          sql`update ${sql.identifier(table)} set ${sql.join(sets, sql`, `)}
              where tenant_id = ${tenantId} and ${keyCond} and ${sql.join(conds, sql` and `)}`,
        );
      }
      const last = rows.rows[rows.rows.length - 1];
      if (last) job.cursor[table] = keyCols.map((k) => last[k]);
      return rows.rows.length;
    }),
  );
}

async function filesBatch(deps: EncryptionDeps, tenantId: string, job: EncryptionJob, until: number): Promise<boolean> {
  const files = deps.files;
  if (!files) return true;
  const kr = await loadKeyring(deps.db, tenantId);
  const target = job.kind === "decrypt" ? null : (kr?.active?.id ?? null);
  const after = (job.cursor.files as string | undefined) ?? "";
  const all = await files.list(tenantId);
  for (const f of all) {
    if (f.key <= after) continue;
    if (Date.now() > until) return false;
    job.done++;
    job.cursor.files = f.key;
    if (fileStaysPlain(f.key) || Date.now() - f.mtimeMs < FILE_QUIET_MS) continue;
    const have = await files.sealedKeyId(tenantId, f.key);
    if (have === target) continue;
    const data = await files.get(tenantId, f.key);
    await files.put(tenantId, f.key, data, { plain: job.kind === "decrypt" });
  }
  return true;
}

async function vectorsBatch(deps: EncryptionDeps, tenantId: string, job: EncryptionJob): Promise<boolean> {
  if (!deps.vectors) return true;
  const kr = await loadKeyring(deps.db, tenantId);
  if (!kr) return true;
  const offset = (job.cursor.vectors as string | number | null | undefined) ?? null;
  const r = await deps.vectors.resealPage(
    tenantId,
    offset,
    (_kr, where, text) => transform(job.kind, kr, where, text).next,
  );
  job.done += r.seen;
  job.cursor.vectors = r.next;
  return r.next === null;
}

/** Values in the tables that are not yet as the job wants them (decrypt: still sealed; else: not under the active key). */
export async function remainingValues(db: Db, tenantId: string, kind: EncryptionJobKind): Promise<number> {
  const kr = await loadKeyring(db, tenantId);
  const active = kr?.active?.id;
  let n = 0;
  await systemScope(() =>
    withTenant(db, tenantId, async (tx) => {
      for (const t of tables()) {
        const conds = t.cols.map((c) => {
          const v = c.kind === "text" ? sql`${sql.identifier(c.col)}` : sql`(${sql.identifier(c.col)} #>> '{}')`;
          const isStr = c.kind === "text" ? sql`true` : sql`jsonb_typeof(${sql.identifier(c.col)}) = 'string'`;
          if (kind === "decrypt") return sql`(${isStr} and ${v} like 'e1:%')`;
          if (c.kind === "text") return sql`(${v} <> '' and ${v} not like ${`e1:${active}:%`})`;
          return sql`(${sql.identifier(c.col)} is not null and not (${isStr} and ${v} like ${`e1:${active}:%`}))`;
        });
        const r = await tx.execute<{ n: number }>(
          sql`select count(*)::int as n from ${sql.identifier(t.table)} where tenant_id = ${tenantId}
              and (${sql.join(conds, sql` or `)})`,
        );
        n += r.rows[0]?.n ?? 0;
      }
    }),
  );
  return n;
}

async function remainingFiles(deps: EncryptionDeps, tenantId: string, kind: EncryptionJobKind): Promise<number> {
  if (!deps.files) return 0;
  const kr = await loadKeyring(deps.db, tenantId);
  const target = kind === "decrypt" ? null : (kr?.active?.id ?? null);
  let n = 0;
  for (const f of await deps.files.list(tenantId)) {
    if (fileStaysPlain(f.key)) continue;
    if ((await deps.files.sealedKeyId(tenantId, f.key)) !== target) n++;
  }
  return n;
}

/**
 * Work on the workspace's job for up to budgetMs. "more" = call again (the worker queues the next slice), "done" =
 * finished (or nothing to do), "wait" = only the final check is left and it is not time for it yet.
 */
export async function runEncryptionSlice(
  deps: EncryptionDeps,
  tenantId: string,
  budgetMs = 20_000,
): Promise<"more" | "done" | "wait"> {
  const job = await readJob(deps.db, tenantId);
  if (!job || (job.status !== "queued" && job.status !== "running")) return "done";
  const until = Date.now() + budgetMs;
  forgetKeyring(tenantId);
  try {
    if (job.status === "queued") {
      job.status = "running";
      if (!job.total) job.total = await countTotal(deps, tenantId);
    }
    const order = phases();
    while (Date.now() < until) {
      job.heartbeatAt = new Date().toISOString();
      if (job.phase === "files") {
        if (await filesBatch(deps, tenantId, job, until)) job.phase = "vectors";
      } else if (job.phase === "vectors") {
        if (await vectorsBatch(deps, tenantId, job)) job.phase = "verify";
      } else if (job.phase === "verify") {
        const settle = deps.settleMs ?? cacheSettleMs();
        if (Date.now() - Date.parse(job.startedAt) < settle) {
          await saveJob(deps.db, tenantId, job);
          return "wait";
        }
        const left =
          (await remainingValues(deps.db, tenantId, job.kind)) + (await remainingFiles(deps, tenantId, job.kind));
        if (left > 0 && job.passes + 1 < MAX_PASSES) {
          // Written under a stale key by another process during the job, or changed while read: go round again.
          job.passes++;
          job.cursor = {};
          job.phase = order[0]!;
          continue;
        }
        if (left > 0)
          throw new Error(`${left} items could not be ${job.kind === "decrypt" ? "decrypted" : "re-encrypted"}`);
        await finish(deps.db, tenantId, job);
        return "done";
      } else {
        const seen = await tableBatch(deps, tenantId, job, job.phase);
        job.done += seen;
        if (seen < BATCH) job.phase = order[order.indexOf(job.phase) + 1]!;
      }
      await saveJob(deps.db, tenantId, job);
    }
    await saveJob(deps.db, tenantId, job);
    return "more";
  } catch (e) {
    job.status = "failed";
    job.error = (e as Error).message;
    job.finishedAt = new Date().toISOString();
    await saveJob(deps.db, tenantId, job).catch(() => {});
    log.error("encryption job failed", { tenant_id: tenantId, kind: job.kind, error: job.error });
    return "done";
  }
}

function cacheSettleMs(): number {
  const s = Number(process.env.CONTENT_KEY_CACHE_SECONDS);
  return (Number.isFinite(s) && s >= 0 ? s : 300) * 1000 + 5_000;
}

async function finish(db: Db, tenantId: string, job: EncryptionJob) {
  job.status = "done";
  job.phase = "done";
  job.done = Math.max(job.done, job.total);
  job.finishedAt = new Date().toISOString();
  if (job.kind === "rotate_dek" || job.kind === "decrypt") await destroyRetiringKeys(db, tenantId);
  await saveJob(
    db,
    tenantId,
    job,
    job.kind === "encrypt"
      ? { encryptedAt: new Date(), migratePending: false }
      : job.kind === "decrypt"
        ? { encryptedAt: null }
        : {},
  );
  if (job.kind === "decrypt") {
    // Nothing is sealed any more: the remaining (active) key goes too, so a later "Encrypt" starts from a new one.
    await withTenant(db, tenantId, (tx) =>
      tx.execute(
        sql`update content_keys set status = 'retiring', retired_at = now() where tenant_id = ${tenantId} and status = 'active'`,
      ),
    );
    await destroyRetiringKeys(db, tenantId);
  }
  forgetKeyring(tenantId);
}

/** The worker's handler for job kind "encryption": slices until the budget is used, then queues the next slice. */
export async function encryptionJobHandler(deps: EncryptionDeps, tenantId: string, budgetMs = 50_000): Promise<void> {
  const end = Date.now() + budgetMs;
  for (;;) {
    const r = await runEncryptionSlice(deps, tenantId, Math.min(20_000, Math.max(1_000, end - Date.now())));
    if (r === "done") return;
    if (r === "wait" || Date.now() >= end) {
      const job = await readJob(deps.db, tenantId);
      if (job) {
        await withTenant(deps.db, tenantId, (tx) =>
          tx.insert(botJobs).values({
            id: randomUUID(),
            tenantId,
            kind: "encryption",
            refId: job.id,
            runAt: new Date(Date.now() + (r === "wait" ? 15_000 : 0)),
          }),
        );
      }
      return;
    }
  }
}
