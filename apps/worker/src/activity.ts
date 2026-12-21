/**
 * Activity log jobs in the worker: forwarding new rows to each workspace's security log system (every sweep, about
 * every 30 seconds) and the nightly retention purge (once a day, after 02:00 UTC). Both are safe to run on several
 * workers at once: the purge is idempotent and a forward only moves the cursor it read.
 */
import { type AppConfig, log, SYSTEM_TENANT, sendToSiem } from "@inferazo/core";
import {
  type Db,
  dueActivityForwards,
  type ForwardConfig,
  featureSettings,
  forwardTenantBatch,
  purgeActivityLog,
  siemTargetFrom,
  withTenant,
} from "@inferazo/db";
import { assertAllowedHost, binding, installKey, unseal } from "@inferazo/gateway";
import { and, eq } from "drizzle-orm";
import { labelEvent } from "../../web/lib/activity-labels";

export async function forwardActivity(db: Db, cfg: AppConfig, env = process.env): Promise<number> {
  const key = installKey({ CONNECTOR_SECRET_KEY: env.CONNECTOR_SECRET_KEY, APP_SECRET: cfg.appSecret });
  let sent = 0;
  for (const tenantId of await dueActivityForwards(db)) {
    try {
      const [row] = await withTenant(db, tenantId, (tx) =>
        tx
          .select()
          .from(featureSettings)
          .where(and(eq(featureSettings.tenantId, tenantId), eq(featureSettings.feature, "activity"))),
      );
      if (!row) continue;
      const secrets = row.secretsEnc
        ? unseal<Record<string, string>>(row.secretsEnc, key, binding(tenantId, "feature:activity"))
        : null;
      const t = siemTargetFrom(row.config as ForwardConfig, secrets, new URL(cfg.appUrl).hostname);
      if (!t) continue;
      const r = await forwardTenantBatch(db, tenantId, {
        target: t.target,
        labeller: labelEvent,
        send: async (target, events) => {
          await assertAllowedHost(t.host, cfg.mode, env);
          await sendToSiem(target, events);
        },
      });
      sent += r.sent;
      if (r.failed)
        log.warn("activity forwarding failed", { tenant_id: tenantId, error: r.failed, dead: r.deadLettered });
    } catch (e) {
      log.error("activity forwarding error", { tenant_id: tenantId, error: (e as Error).message });
    }
  }
  return sent;
}

let lastPurgeDay = "";

/** Runs the purge once per UTC day, from 02:00. Returns the rows removed (0 when it was not time). */
export async function nightlyPurge(db: Db, now = new Date()): Promise<number> {
  const day = now.toISOString().slice(0, 10);
  if (day === lastPurgeDay || now.getUTCHours() < 2) return 0;
  lastPurgeDay = day;
  const res = await purgeActivityLog(db);
  let n = 0;
  for (const r of res) {
    n += r.rows;
    log.info("activity log purged", { tenant_id: r.tenantId, rows: r.rows, retention_days: r.retentionDays });
  }
  if (res.length === 0) log.info("activity log purge: nothing older than retention", { tenant_id: SYSTEM_TENANT });
  return n;
}
