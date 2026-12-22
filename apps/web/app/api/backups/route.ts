import { loadConfig } from "@inferazo/core";
import { withTenant } from "@inferazo/db";
import { audit } from "@/lib/server/admin";
import {
  backupRoot,
  DEFAULT_KEEP,
  getBackupConfig,
  listRuns,
  runBackup,
  SAAS_KEEP,
} from "@/lib/server/appliance/backups";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { setFeature } from "@/lib/server/features";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const mode = loadConfig().mode;
  const cfg = await getBackupConfig(ctx.tenantId);
  const runs = await listRuns(ctx.tenantId);
  const backups = runs.filter((r) => r.kind === "backup");
  const lastOk = backups.find((r) => r.status === "ok");
  const lastRestore = runs.find((r) => r.kind === "restore_test" && r.status !== "running");
  return json({
    mode,
    config: {
      hasKey: !!cfg.publicKeyPem,
      keyId: cfg.keyId ?? null,
      keyCreatedAt: cfg.keyCreatedAt ?? null,
      hour: mode === "onprem" ? (cfg.hour ?? null) : null,
      keep: mode === "saas" ? SAAS_KEEP : (cfg.keep ?? DEFAULT_KEEP),
      // On-prem admins see where backups go; Inferazo Cloud doesn't show its server paths.
      target: mode === "onprem" ? backupRoot() : null,
    },
    lastBackup: lastOk ? { id: lastOk.id, at: lastOk.createdAt, sizeBytes: lastOk.sizeBytes } : null,
    lastRestore: lastRestore
      ? { at: lastRestore.createdAt, ok: lastRestore.status === "ok", detail: lastRestore.manifest }
      : null,
    kept: backups.filter((r) => r.status === "ok").length,
    runs: runs.map((r) => ({
      id: r.id,
      kind: r.kind,
      status: r.status,
      sizeBytes: r.sizeBytes,
      manifest: r.manifest,
      error: r.error,
      createdAt: r.createdAt,
      finishedAt: r.finishedAt,
    })),
  });
});

/** Back up now. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const r = await runBackup(ctx.tenantId, { userId: ctx.userId, email: ctx.email });
  return json(r, r.status === "ok" ? 201 : 500);
});

/** Schedule (on-prem): { hour: 0-23 | null, keep: 1-365 }. */
export const PATCH = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  if (loadConfig().mode === "saas") {
    throw new HttpError(400, "app.inferazo.com keeps your last 3 exports; there is no schedule to set");
  }
  const b = await readJson<{ hour?: unknown; keep?: unknown }>(req);
  const patch: Record<string, unknown> = {};
  if (b.hour !== undefined) {
    if (b.hour !== null && !(Number.isInteger(b.hour) && (b.hour as number) >= 0 && (b.hour as number) <= 23))
      throw new HttpError(400, "hour must be 0-23 or null");
    patch.hour = b.hour;
  }
  if (b.keep !== undefined) {
    if (!(Number.isInteger(b.keep) && (b.keep as number) >= 1 && (b.keep as number) <= 365))
      throw new HttpError(400, "keep must be 1-365");
    patch.keep = b.keep;
  }
  if (Object.keys(patch).length === 0) throw new HttpError(400, "Nothing to change");
  await withTenant(db(), ctx.tenantId, (tx) => setFeature(tx, ctx.tenantId, "backups", patch, ctx.userId));
  await audit(ctx, "admin.backup_schedule", "backups", ctx.tenantId, patch);
  return json({ ok: true });
});
