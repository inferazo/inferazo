import { loadConfig, log, SYSTEM_TENANT } from "@inferazo/core";
import { backupRuns, getDb, organization, withTenant } from "@inferazo/db";
import { and, eq, gte } from "drizzle-orm";
import { getBackupConfig, runBackup } from "./backups";

/**
 * Nightly backups, on-prem only: started once per server process from instrumentation.ts. Every 10 minutes it
 * looks at each workspace's schedule; once the clock is past the chosen hour and there is no good backup since
 * that hour today, it backs up. A restart after the hour still catches up the same night. BACKUP_SCHEDULER=0
 * turns the timer off (backups are then made only with Back up now).
 */
const g = globalThis as unknown as { __izBackupTimer?: NodeJS.Timeout };

export function dueSince(now: Date, hour: number): Date | null {
  const since = new Date(now);
  since.setHours(hour, 0, 0, 0);
  return now >= since ? since : null;
}

export async function backupDueTenants(now = new Date()): Promise<string[]> {
  const d = getDb(loadConfig().databaseUrl);
  const orgs = await d.select({ id: organization.id }).from(organization);
  const due: string[] = [];
  for (const o of orgs) {
    const cfg = await getBackupConfig(o.id);
    if (typeof cfg.hour !== "number" || !cfg.publicKeyPem) continue;
    const since = dueSince(now, cfg.hour);
    if (!since) continue;
    const done = await withTenant(d, o.id, (tx) =>
      tx
        .select({ id: backupRuns.id })
        .from(backupRuns)
        .where(
          and(
            eq(backupRuns.tenantId, o.id),
            eq(backupRuns.kind, "backup"),
            eq(backupRuns.status, "ok"),
            gte(backupRuns.createdAt, since),
          ),
        )
        .limit(1),
    );
    if (done.length === 0) due.push(o.id);
  }
  return due;
}

export async function runDueBackups(now = new Date()): Promise<number> {
  let n = 0;
  for (const t of await backupDueTenants(now)) {
    const r = await runBackup(t, null).catch((e) => ({ status: "failed", error: (e as Error).message }));
    log.info("nightly backup", { tenant_id: t, status: r.status });
    n++;
  }
  return n;
}

export function startBackupScheduler(): void {
  if (g.__izBackupTimer || process.env.BACKUP_SCHEDULER === "0" || loadConfig().mode !== "onprem") return;
  let busy = false;
  g.__izBackupTimer = setInterval(() => {
    if (busy) return;
    busy = true;
    runDueBackups()
      .catch((e) => log.warn("backup scheduler", { tenant_id: SYSTEM_TENANT, error: (e as Error).message }))
      .finally(() => {
        busy = false;
      });
  }, 600_000);
  g.__izBackupTimer.unref();
}
