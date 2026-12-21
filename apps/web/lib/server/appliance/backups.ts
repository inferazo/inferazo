import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { assertSafeId, loadConfig, tenantPrefix } from "@inferazo/core";
import { backupRuns, keyStoreFile, logActivity, systemScope, TENANT_TABLES, withTenant } from "@inferazo/db";
import { and, desc, eq, sql } from "drizzle-orm";
import { getFeature, setFeature } from "../features";
import { HttpError } from "../http";
import { db } from "../services";
import {
  type Entry,
  keyIdOf,
  newAdminKeyPair,
  publicFromPrivate,
  readBackup,
  sha256,
  writeBackup,
} from "./backup-format";

/**
 * Backups (S.backups). One tenant's data: every TENANT_TABLES row (read inside withTenant, so RLS applies) and
 * every file under tenants/<id>/, with a manifest of sha256 sums and row counts, written as one encrypted .izb
 * file (backup-format.ts) to BACKUP_DIR/<tenant_id>/. Not backed up: the search index (rebuilt from the
 * documents on restore) and model files (re-downloaded from the signed recipe bundle).
 *
 * The admins' X25519 private key is shown once when it is made and never stored; restore tests need it pasted.
 */
export interface BackupConfig {
  publicKeyPem?: string;
  keyId?: string;
  keyCreatedAt?: string;
  /** nightly schedule (on-prem only): hour 0-23 in the server's time zone, or null = off */
  hour?: number | null;
  keep?: number;
  target?: string;
}

export const DEFAULT_KEEP = 30;
export const SAAS_KEEP = 3;

export function backupRoot(): string {
  const c = loadConfig();
  return path.resolve(process.env.BACKUP_DIR || path.resolve(c.storageDir, "..", "backups"));
}

function tenantDir(tenantId: string): string {
  assertSafeId("tenant id", tenantId);
  return path.join(backupRoot(), tenantId);
}

export function backupFile(tenantId: string, runId: string): string {
  assertSafeId("backup id", runId);
  return path.join(tenantDir(tenantId), `${runId}.izb`);
}

export async function getBackupConfig(tenantId: string): Promise<BackupConfig> {
  return (await withTenant(db(), tenantId, (tx) => getFeature<Record<string, unknown>>(tx, tenantId, "backups")))
    .config as BackupConfig;
}

/** Make the admins' key pair. Replacing a key means older backups need the older key. */
export async function createKey(tenantId: string, userId: string) {
  const k = newAdminKeyPair();
  await withTenant(db(), tenantId, (tx) =>
    setFeature(
      tx,
      tenantId,
      "backups",
      { publicKeyPem: k.publicKeyPem, keyId: k.keyId, keyCreatedAt: new Date().toISOString() },
      userId,
    ),
  );
  return k;
}

async function* walk(dir: string, base: string): AsyncGenerator<string> {
  let names: string[] = [];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  for (const n of names.sort()) {
    const p = path.join(dir, n);
    const s = await stat(p);
    if (s.isDirectory()) yield* walk(p, base);
    else if (s.isFile()) yield path.relative(base, p);
  }
}

interface Manifest {
  tenantId: string;
  createdAt: string;
  appVersion: string;
  tables: Record<string, { rows: number; sha256: string; bytes: number }>;
  files: Record<string, { sha256: string; bytes: number }>;
  skipped: string[];
}

/** Read the tenant's rows table by table (inside RLS) and its files, building the manifest as it goes. */
async function collect(tenantId: string): Promise<{ manifest: Manifest; entries: Entry[]; files: string[] }> {
  const tables: Manifest["tables"] = {};
  const entries: Entry[] = [];
  // A backup holds every space's rows: it reads as a system task, not limited to the admin's current space.
  await systemScope(() =>
    withTenant(db(), tenantId, async (tx) => {
      for (const t of TENANT_TABLES) {
        const r = await tx.execute(sql`select * from ${sql.identifier(t)} where tenant_id = ${tenantId}`);
        const data = Buffer.from(JSON.stringify(r.rows), "utf8");
        tables[t] = { rows: r.rows.length, sha256: sha256(data), bytes: data.length };
        entries.push({ name: `tables/${t}.json`, data });
      }
    }),
  );
  // Content encryption: rows and files are in the backup as stored (sealed). The workspace's key file goes with them
  // (inside this backup, which only the admins' private key opens), so a restore does not depend on this server's
  // key store. It still needs the server's master key (docs/security/encryption-at-rest.md "Backups").
  const keyFile = await keyStoreFile(tenantId);
  if (keyFile) entries.push({ name: `keys/${tenantId}.json`, data: keyFile });
  const root = path.resolve(loadConfig().storageDir, tenantPrefix(tenantId));
  const files: string[] = [];
  for await (const rel of walk(root, root)) files.push(rel);
  return {
    manifest: {
      tenantId,
      createdAt: new Date().toISOString(),
      appVersion: process.env.INFERAZO_VERSION ?? "dev",
      tables,
      files: {},
      skipped: ["search index (rebuilt from the documents)", "model files (from the signed recipe bundle)"],
    },
    entries,
    files: files.map((f) => f.split(path.sep).join("/")),
  };
}

/** Write one tenant's encrypted backup to file, encrypted to publicKeyPem. */
export async function writeTenantBackup(tenantId: string, file: string, publicKeyPem: string) {
  const { manifest, entries, files } = await collect(tenantId);
  const root = path.resolve(loadConfig().storageDir, tenantPrefix(tenantId));
  // File hashes are computed while streaming; the manifest goes last so it can carry them.
  async function* all(): AsyncGenerator<Entry> {
    for (const e of entries) yield e;
    for (const rel of files) {
      const data = await readFile(path.join(root, rel));
      manifest.files[rel] = { sha256: sha256(data), bytes: data.length };
      yield { name: `files/${rel}`, data };
    }
    yield { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest), "utf8") };
  }
  const w = await writeBackup(file, { tenantId, adminPublicKeyPem: publicKeyPem }, all());
  return { w, manifest, files };
}

/**
 * For the acceptance report: back up with a throwaway key into a scratch folder, restore-check it, delete it.
 * Proves the backup path works on this server without needing the admins' key.
 */
export async function selfTestBackup(tenantId: string): Promise<RestoreCheck & { bytes: number; ms: number }> {
  const t0 = Date.now();
  const dir = await mkdtemp(path.join(os.tmpdir(), "iz-selftest-"));
  try {
    const k = newAdminKeyPair();
    const file = path.join(dir, "self-test.izb");
    const { w } = await writeTenantBackup(tenantId, file, k.publicKeyPem);
    const check = await verifyBackupFile(file, k.privateKeyPem, tenantId);
    return { ...check, bytes: w.bytes, ms: Date.now() - t0 };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export interface RunResult {
  id: string;
  status: "ok" | "failed";
  sizeBytes: number | null;
  error: string | null;
}

/** Back up now. who = null for the nightly job. */
export async function runBackup(tenantId: string, who: { userId: string; email: string } | null): Promise<RunResult> {
  const cfg = await getBackupConfig(tenantId);
  if (!cfg.publicKeyPem) throw new HttpError(409, "Make the backup key first", "no_backup_key");
  const id = crypto.randomUUID().replace(/-/g, "");
  const file = backupFile(tenantId, id);
  await withTenant(db(), tenantId, (tx) =>
    tx.insert(backupRuns).values({ id, tenantId, kind: "backup", status: "running", createdBy: who?.userId ?? null }),
  );
  let result: RunResult;
  try {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const { w, manifest, files } = await writeTenantBackup(tenantId, file, cfg.publicKeyPem);
    const summary = {
      keyId: cfg.keyId ?? keyIdOf(cfg.publicKeyPem),
      sha256: w.sha256,
      tables: Object.fromEntries(Object.entries(manifest.tables).map(([k, v]) => [k, v.rows])),
      files: files.length,
      skipped: manifest.skipped,
    };
    await withTenant(db(), tenantId, async (tx) => {
      await tx
        .update(backupRuns)
        .set({ status: "ok", sizeBytes: w.bytes, location: file, manifest: summary, finishedAt: new Date() })
        .where(and(eq(backupRuns.tenantId, tenantId), eq(backupRuns.id, id)));
      await logActivity(tx, {
        tenantId,
        actorId: who?.userId ?? null,
        actorEmail: who?.email ?? null,
        action: "backup.finished",
        targetType: "backup",
        targetId: id,
        detail: { bytes: w.bytes, files: files.length, scheduled: who === null },
      });
    });
    result = { id, status: "ok", sizeBytes: w.bytes, error: null };
  } catch (e) {
    await rm(file, { force: true });
    const msg = (e as Error).message.slice(0, 300);
    await withTenant(db(), tenantId, async (tx) => {
      await tx
        .update(backupRuns)
        .set({ status: "failed", error: msg, finishedAt: new Date() })
        .where(and(eq(backupRuns.tenantId, tenantId), eq(backupRuns.id, id)));
      await logActivity(tx, {
        tenantId,
        actorId: who?.userId ?? null,
        actorEmail: who?.email ?? null,
        action: "backup.failed",
        targetType: "backup",
        targetId: id,
        detail: { error: msg },
      });
    });
    result = { id, status: "failed", sizeBytes: null, error: msg };
  }
  await prune(tenantId, cfg);
  return result;
}

/** Keep the newest N good backups; delete older files (their rows stay, marked pruned). */
export async function prune(tenantId: string, cfg: BackupConfig): Promise<number> {
  const keep = loadConfig().mode === "saas" ? SAAS_KEEP : Math.max(1, cfg.keep ?? DEFAULT_KEEP);
  const rows = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(backupRuns)
      .where(and(eq(backupRuns.tenantId, tenantId), eq(backupRuns.kind, "backup"), eq(backupRuns.status, "ok")))
      .orderBy(desc(backupRuns.createdAt)),
  );
  const old = rows.slice(keep);
  for (const r of old) {
    await rm(backupFile(tenantId, r.id), { force: true });
    await withTenant(db(), tenantId, (tx) =>
      tx
        .update(backupRuns)
        .set({ status: "pruned" })
        .where(and(eq(backupRuns.tenantId, tenantId), eq(backupRuns.id, r.id))),
    );
  }
  return old.length;
}

export async function findBackup(tenantId: string, id: string) {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new HttpError(404, "Not found");
  const [r] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(backupRuns)
      .where(and(eq(backupRuns.tenantId, tenantId), eq(backupRuns.id, id), eq(backupRuns.kind, "backup"))),
  );
  if (!r) throw new HttpError(404, "Not found");
  return r;
}

export interface RestoreCheck {
  ok: boolean;
  tables: number;
  rows: number;
  files: number;
  problems: string[];
}

/**
 * Open a backup with a private key into a scratch folder and check every table and file against the manifest.
 * Live data is never touched; the scratch folder is deleted afterwards.
 */
export async function verifyBackupFile(file: string, privateKeyPem: string, tenantId: string): Promise<RestoreCheck> {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "iz-restore-"));
  const got = new Map<string, { sha: string; rows?: number }>();
  let manifest: Manifest | null = null;
  const problems: string[] = [];
  try {
    const header = await readBackup(file, privateKeyPem, async (e) => {
      if (e.name === "manifest.json") {
        manifest = JSON.parse(e.data.toString("utf8")) as Manifest;
        return;
      }
      if (e.name.includes("..") || e.name.startsWith("/")) throw new Error(`Unsafe name in backup: ${e.name}`);
      const dest = path.join(scratch, e.name);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, e.data);
      got.set(e.name, {
        sha: sha256(e.data),
        rows: e.name.startsWith("tables/") ? (JSON.parse(e.data.toString("utf8")) as unknown[]).length : undefined,
      });
    });
    if (header.tenantId !== tenantId) problems.push("backup belongs to another workspace");
    const m = manifest as Manifest | null;
    if (!m) throw new Error("Backup has no manifest");
    let rows = 0;
    for (const [t, v] of Object.entries(m.tables)) {
      const g = got.get(`tables/${t}.json`);
      if (!g) problems.push(`table ${t} missing`);
      else if (g.sha !== v.sha256) problems.push(`table ${t} checksum differs`);
      else if (g.rows !== v.rows) problems.push(`table ${t}: ${g.rows} rows, manifest says ${v.rows}`);
      rows += v.rows;
    }
    for (const [f, v] of Object.entries(m.files)) {
      const g = got.get(`files/${f}`);
      if (!g) problems.push(`file ${f} missing`);
      else if (g.sha !== v.sha256) problems.push(`file ${f} checksum differs`);
    }
    return {
      ok: problems.length === 0,
      tables: Object.keys(m.tables).length,
      rows,
      files: Object.keys(m.files).length,
      problems: problems.slice(0, 20),
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function restoreTest(
  tenantId: string,
  backupId: string,
  privateKeyPem: string,
  who: { userId: string; email: string },
) {
  const b = await findBackup(tenantId, backupId);
  if (b.status !== "ok") throw new HttpError(409, "That backup is not available", "backup_unavailable");
  let pemPub: string;
  try {
    pemPub = publicFromPrivate(privateKeyPem);
  } catch {
    throw new HttpError(400, "That is not a backup key (paste the whole PEM file)", "bad_key");
  }
  const wanted = (b.manifest as { keyId?: string }).keyId;
  if (wanted && keyIdOf(pemPub) !== wanted) {
    throw new HttpError(400, "That key does not open this backup (it was made with another key)", "wrong_key");
  }
  const id = crypto.randomUUID().replace(/-/g, "");
  await withTenant(db(), tenantId, (tx) =>
    tx.insert(backupRuns).values({ id, tenantId, kind: "restore_test", status: "running", createdBy: who.userId }),
  );
  let check: RestoreCheck;
  try {
    check = await verifyBackupFile(backupFile(tenantId, backupId), privateKeyPem, tenantId);
  } catch (e) {
    check = { ok: false, tables: 0, rows: 0, files: 0, problems: [(e as Error).message.slice(0, 300)] };
  }
  await withTenant(db(), tenantId, async (tx) => {
    await tx
      .update(backupRuns)
      .set({
        status: check.ok ? "ok" : "failed",
        manifest: { backupId, ...check },
        error: check.ok ? null : check.problems.join("; ").slice(0, 500),
        finishedAt: new Date(),
      })
      .where(and(eq(backupRuns.tenantId, tenantId), eq(backupRuns.id, id)));
    await logActivity(tx, {
      tenantId,
      actorId: who.userId,
      actorEmail: who.email,
      action: "backup.restore_test",
      targetType: "backup",
      targetId: backupId,
      detail: { ok: check.ok, rows: check.rows, files: check.files },
    });
  });
  return { id, ...check };
}

export async function listRuns(tenantId: string, limit = 40) {
  return withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(backupRuns)
      .where(eq(backupRuns.tenantId, tenantId))
      .orderBy(desc(backupRuns.createdAt))
      .limit(limit),
  );
}
