import { loadConfig, type SiemTarget } from "@inferazo/core";
import {
  type ActivityRow,
  activityLog,
  type ForwardConfig,
  getForwardState,
  siemTargetFrom,
  type Tx,
  tenantSettings,
} from "@inferazo/db";
import { assertAllowedHost } from "@inferazo/gateway";
import { eq, gte, like, lt, type SQL } from "drizzle-orm";
import { actorLabel, labelEvent } from "@/lib/activity-labels";
import { getFeature, getFeatureSecrets } from "./features";

export type { ForwardConfig };

import { HttpError } from "./http";

/** Retention bounds. Inferazo Cloud keeps 14 days, fixed (the same rule is in purge_activity_log()). */
export const RETENTION = { min: 90, max: 2555, default: 365, trial: 14 } as const;
export const RETENTION_CHOICES = [90, 180, 365, 730, 1095, 1825, 2555] as const;

/** The filters of the Activity page, shared by the list and the export: action prefix, connector, date range. */
export function activityFilters(tenantId: string, q: URLSearchParams): SQL[] {
  const where: SQL[] = [eq(activityLog.tenantId, tenantId)];
  const connector = q.get("connector");
  if (connector) where.push(eq(activityLog.targetType, "connector"), eq(activityLog.targetId, connector));
  const action = q.get("action");
  if (action && /^[a-z_.]{1,40}$/.test(action)) where.push(like(activityLog.action, `${action}%`));
  const from = q.get("from");
  if (from) where.push(gte(activityLog.createdAt, parseDay(from, "from")));
  const to = q.get("to");
  // "to" is a day, inclusive: everything before the start of the next day.
  if (to) where.push(lt(activityLog.createdAt, new Date(parseDay(to, "to").getTime() + 86_400_000)));
  return where;
}

function parseDay(v: string, name: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new HttpError(400, `${name} must be a date like 2026-12-31`);
  const d = new Date(`${v}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) throw new HttpError(400, `${name} must be a date like 2026-12-31`);
  return d;
}

export async function retentionOf(tx: Tx, tenantId: string): Promise<{ days: number; fixed: boolean }> {
  const [t] = await tx
    .select({ plan: tenantSettings.plan, days: tenantSettings.activityRetentionDays })
    .from(tenantSettings)
    .where(eq(tenantSettings.tenantId, tenantId));
  if (t?.plan === "trial") return { days: RETENTION.trial, fixed: true };
  return { days: t?.days ?? RETENTION.default, fixed: false };
}

export async function activitySettings(tx: Tx, tenantId: string) {
  const f = await getFeature<ForwardConfig & Record<string, unknown>>(tx, tenantId, "activity");
  const secrets = f.hasSecrets ? await getFeatureSecrets(tx, tenantId, "activity") : null;
  const state = await getForwardState(tx, tenantId);
  return {
    retention: await retentionOf(tx, tenantId),
    retentionChoices: RETENTION_CHOICES,
    forwarding: { ...f.config, hasWebhookSecret: !!secrets?.webhookSecret },
    state: state && {
      sentCount: Number(state.sentCount),
      deadLetterCount: Number(state.deadLetterCount),
      attempts: state.attempts,
      nextAttemptAt: state.nextAttemptAt,
      lastError: state.lastError,
      lastErrorAt: state.lastErrorAt,
      lastSuccessAt: state.lastSuccessAt,
    },
  };
}

/** Where forwarding goes, from the saved settings (null = not set up). Checks the host on Inferazo Cloud. */
export async function forwardTarget(
  cfg: ForwardConfig,
  secrets: Record<string, string> | null,
  mode = loadConfig().mode,
): Promise<SiemTarget | null> {
  const t = siemTargetFrom(cfg, secrets, new URL(loadConfig().appUrl).hostname);
  if (!t) return null;
  await assertAllowedHost(t.host, mode);
  return t.target;
}

/** Checks a settings body; returns the clean config. Throws 400 with a plain message. */
export function cleanForwardConfig(b: ForwardConfig, mode = loadConfig().mode): ForwardConfig {
  const out: ForwardConfig = { forwardEnabled: !!b.forwardEnabled };
  if (b.kind !== "syslog" && b.kind !== "webhook") {
    if (b.forwardEnabled) throw new HttpError(400, "Pick syslog or webhook");
    return out;
  }
  out.kind = b.kind;
  if (b.kind === "webhook") {
    let u: URL;
    try {
      u = new URL(String(b.url ?? ""));
    } catch {
      throw new HttpError(400, "The webhook address must be a full URL, like https://siem.example.com/inferazo");
    }
    if (u.protocol !== "https:" && !(mode === "onprem" && u.protocol === "http:"))
      throw new HttpError(400, "The webhook address must start with https://");
    if (u.username || u.password) throw new HttpError(400, "Put no user name or password in the webhook address");
    out.url = u.toString();
    return out;
  }
  const host = String(b.host ?? "").trim();
  if (!/^[A-Za-z0-9.:\-[\]]{1,253}$/.test(host)) throw new HttpError(400, "Enter the syslog server's host name or IP");
  const port = Number(b.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, "The port must be 1 to 65535");
  out.host = host.replace(/^\[|\]$/g, "");
  out.port = port;
  out.transport = b.transport === "udp" ? "udp" : "tls";
  if (b.facility !== undefined && b.facility !== null && String(b.facility) !== "") {
    const f = Number(b.facility);
    if (!Number.isInteger(f) || f < 0 || f > 23) throw new HttpError(400, "The facility must be 0 to 23");
    out.facility = f;
  }
  if (b.hostname) {
    if (!/^[\x21-\x7e]{1,255}$/.test(b.hostname)) throw new HttpError(400, "The host name may not contain spaces");
    out.hostname = b.hostname;
  }
  if (b.caPem) {
    if (!/-----BEGIN CERTIFICATE-----/.test(b.caPem) || b.caPem.length > 20_000)
      throw new HttpError(400, "The CA certificate must be PEM text (-----BEGIN CERTIFICATE-----)");
    out.caPem = b.caPem;
  }
  return out;
}

export function describeDestination(c: ForwardConfig): string {
  if (c.kind === "webhook" && c.url) return `webhook ${new URL(c.url).host}`;
  if (c.kind === "syslog" && c.host) return `syslog ${c.host}:${c.port} (${c.transport === "udp" ? "UDP" : "TLS"})`;
  return "nowhere";
}

// ---- export ----

export const EXPORT_COLUMNS = [
  "Time (UTC)",
  "Who",
  "What",
  "Details",
  "Action",
  "Actor ID",
  "Actor email",
  "Target type",
  "Target ID",
  "Model",
  "Tokens in",
  "Tokens out",
  "Cost (USD)",
  "Question text",
  "Detail (JSON)",
  "Entry number",
  "Previous hash",
  "Hash",
  "ID",
] as const;

/** One CSV cell: quoted when needed; a leading = + - @ (or tab/CR) is prefixed with ' so spreadsheets never run it. */
export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? "" : typeof v === "string" ? v : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csvRow(cells: unknown[]): string {
  return `${cells.map(csvCell).join(",")}\r\n`;
}

export function exportCsvLine(r: ActivityRow): string {
  const { label, details } = labelEvent(r.action, r.detail ?? {});
  return csvRow([
    new Date(r.createdAt).toISOString(),
    actorLabel(r),
    label,
    details.join(" · "),
    r.action,
    r.actorId,
    r.actorEmail,
    r.targetType,
    r.targetId,
    r.model,
    r.promptTokens,
    r.completionTokens,
    r.costUsd === null || r.costUsd === undefined ? "" : Number(r.costUsd),
    r.promptText,
    JSON.stringify(r.detail ?? {}),
    r.seq,
    r.prevHash,
    r.hash,
    r.id,
  ]);
}

/** JSON Lines: every stored field under its own name, plus who / label / details in words. */
export function exportJsonLine(r: ActivityRow): string {
  const { label, details } = labelEvent(r.action, r.detail ?? {});
  return `${JSON.stringify({
    time: new Date(r.createdAt).toISOString(),
    who: actorLabel(r),
    label,
    details,
    action: r.action,
    actorId: r.actorId,
    actorEmail: r.actorEmail,
    targetType: r.targetType,
    targetId: r.targetId,
    detail: r.detail ?? {},
    model: r.model,
    promptTokens: r.promptTokens,
    completionTokens: r.completionTokens,
    costUsd: r.costUsd === null || r.costUsd === undefined ? null : Number(r.costUsd),
    promptText: r.promptText,
    seq: Number(r.seq),
    prevHash: r.prevHash,
    hash: r.hash,
    id: r.id,
    tenantId: r.tenantId,
  })}\n`;
}
