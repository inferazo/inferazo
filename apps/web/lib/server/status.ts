import { loadConfig, trialModels } from "@inferazo/core";
import {
  activityLog,
  backupRuns,
  computers,
  connectors,
  modelSources,
  type tenantSettings,
  updateBundles,
  withTenant,
} from "@inferazo/db";
import { and, count, countDistinct, desc, eq, gte, inArray } from "drizzle-orm";
import pkg from "../../package.json";
import type { TenantContext } from "./context";
import { deskRunner } from "./desk";
import { type DeskHostAlert, HostDeskRunner } from "./desk-host-client";
import { deskAlertScope, deskSafety } from "./desk-safety";
import { gw } from "./gateway";
import { detectHardware, type Hardware } from "./hardware";
import { db } from "./services";
import { getSettings } from "./tenants";

/**
 * Status (S.status): is everything up, what model is loaded, how busy, last backup, versions and (on-prem, for
 * admins) GPU, memory and disk. Probes run from the web process with short timeouts; nothing here calls a model
 * (a GET of the model server's /models list is enough to know it answers, and costs nothing on OpenRouter).
 *
 * What a member sees: services, KPIs and versions. Host details (CPU, RAM, disk, GPUs) only for admins, and only
 * on-prem: on Inferazo Cloud the machine is shared, so its details are not a tenant's business.
 */
export type ServiceState = "ok" | "down" | "off" | "warn";

export interface ServiceRow {
  key: string;
  label: string;
  detail: string;
  state: ServiceState;
  ms: number | null;
  version?: string | null;
}

export interface Probe {
  key: string;
  label: string;
  url: string;
  headers?: Record<string, string>;
  /** Turns the JSON body into a detail line and version. */
  read?: (body: unknown) => { detail?: string; version?: string | null };
}

/** GET each probe with a timeout; a failure or non-2xx is "down" with the reason. */
export async function runProbes(probes: Probe[], f: typeof fetch = fetch, timeoutMs = 3000): Promise<ServiceRow[]> {
  return Promise.all(
    probes.map(async (p) => {
      const t0 = performance.now();
      try {
        const r = await f(p.url, { headers: p.headers, signal: AbortSignal.timeout(timeoutMs) });
        const ms = Math.round(performance.now() - t0);
        if (!r.ok) return { key: p.key, label: p.label, detail: `answered ${r.status}`, state: "down" as const, ms };
        const body = await r.json().catch(() => ({}));
        const extra = p.read?.(body) ?? {};
        return {
          key: p.key,
          label: p.label,
          detail: extra.detail ?? `answered in ${ms} ms`,
          state: "ok" as const,
          ms,
          version: extra.version ?? null,
        };
      } catch (e) {
        const msg = (e as Error).name === "TimeoutError" ? `no answer in ${timeoutMs / 1000} s` : "not reachable";
        return { key: p.key, label: p.label, detail: msg, state: "down" as const, ms: null };
      }
    }),
  );
}

/** "All services running", or which ones are not. */
export function headline(rows: ServiceRow[]): { ok: boolean; text: string } {
  const bad = rows.filter((r) => r.state === "down");
  if (bad.length === 0) return { ok: true, text: "All services running" };
  return { ok: false, text: `${bad.map((r) => r.label).join(", ")} ${bad.length === 1 ? "is" : "are"} not answering` };
}

type Settings = typeof tenantSettings.$inferSelect;

/** Where Ask's model comes from, to probe its /models list. */
async function modelTarget(ctx: TenantContext, settings: Settings) {
  const cfg = loadConfig();
  if (cfg.mode === "saas") {
    const model =
      settings.askModel && trialModels(cfg.openrouter).includes(settings.askModel)
        ? settings.askModel
        : cfg.openrouter.defaultModel;
    return {
      label: "OpenRouter, zero-data-retention providers only",
      baseUrl: cfg.openrouter.baseUrl,
      model,
      key: undefined,
    };
  }
  if (settings.askSourceId) {
    const [src] = await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .select()
        .from(modelSources)
        .where(and(eq(modelSources.tenantId, ctx.tenantId), eq(modelSources.id, settings.askSourceId as string))),
    );
    if (src)
      return { label: src.name, baseUrl: src.baseUrl, model: src.defaultModel ?? src.models[0] ?? "", key: undefined };
  }
  return {
    label: "This server",
    baseUrl: cfg.localModel.baseUrl ?? "",
    model: cfg.localModel.model ?? "",
    key: cfg.localModel.apiKey,
  };
}

export async function tenantStatus(ctx: TenantContext, f: typeof fetch = fetch) {
  const cfg = loadConfig();
  const admin = ctx.role === "owner" || ctx.role === "admin";
  const since = new Date();
  since.setHours(0, 0, 0, 0);

  const data = await withTenant(db(), ctx.tenantId, async (tx) => {
    const settings = await getSettings(tx, ctx.tenantId);
    const [people] = await tx
      .select({ n: countDistinct(activityLog.actorId) })
      .from(activityLog)
      .where(and(eq(activityLog.tenantId, ctx.tenantId), gte(activityLog.createdAt, since)));
    const [answers] = await tx
      .select({ n: count() })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.tenantId, ctx.tenantId),
          eq(activityLog.action, "ask.question"),
          gte(activityLog.createdAt, since),
        ),
      );
    const [backup] = await tx
      .select()
      .from(backupRuns)
      .where(and(eq(backupRuns.tenantId, ctx.tenantId), eq(backupRuns.kind, "backup"), eq(backupRuns.status, "ok")))
      .orderBy(desc(backupRuns.createdAt))
      .limit(1);
    const [update] = await tx
      .select()
      .from(updateBundles)
      .where(and(eq(updateBundles.tenantId, ctx.tenantId), inArray(updateBundles.status, ["verified", "approved"])))
      .orderBy(desc(updateBundles.createdAt))
      .limit(1);
    const conns = await tx.select().from(connectors).where(eq(connectors.tenantId, ctx.tenantId));
    const desks = await tx.select().from(computers).where(eq(computers.tenantId, ctx.tenantId));
    const cloud = await tx
      .select()
      .from(modelSources)
      .where(and(eq(modelSources.tenantId, ctx.tenantId), eq(modelSources.kind, "openrouter")));
    return { settings, people: people?.n ?? 0, answers: answers?.n ?? 0, backup, update, conns, desks, cloud };
  });

  const model = await modelTarget(ctx, data.settings);
  const qh: Record<string, string> = cfg.qdrantApiKey ? { "api-key": cfg.qdrantApiKey } : {};
  const probes: Probe[] = [
    {
      key: "parser",
      label: "Document reader",
      url: `${cfg.parserUrl}/health`,
      read: (b) => ({
        detail: "PDFs, Word files and scans",
        version: (b as { version?: string }).version,
      }),
    },
    {
      key: "embedder",
      label: "Search encoder",
      url: `${cfg.embedderUrl}/health`,
      read: (b) => {
        const x = b as { model?: string; version?: string };
        return { detail: x.model ? `${x.model} on CPU` : undefined, version: x.version ?? null };
      },
    },
    {
      key: "qdrant",
      label: "Search index",
      url: `${cfg.qdrantUrl.replace(/\/+$/, "")}/`,
      headers: qh,
      read: (b) => ({ detail: "Qdrant", version: (b as { version?: string }).version ?? null }),
    },
  ];
  if (model.baseUrl) {
    probes.push({
      key: "model",
      label: "Model server",
      url: `${model.baseUrl.replace(/\/+$/, "")}/models`,
      headers: model.key ? { authorization: `Bearer ${model.key}` } : undefined,
      read: () => ({ detail: `${model.model} · ${model.label}` }),
    });
  }
  const rows: ServiceRow[] = [
    {
      key: "web",
      label: "Web app",
      detail: `${cfg.mode === "saas" ? "app.inferazo.com" : "this server"}`,
      state: "ok",
      ms: 0,
      version: pkg.version,
    },
    ...(await runProbes(probes, f)),
  ];
  if (!model.baseUrl)
    rows.push({ key: "model", label: "Model server", detail: "no model is configured", state: "down", ms: null });

  const external = gw()
    .pool.keys()
    .filter((k) => k.startsWith(`${ctx.tenantId}:`)).length;
  const ready = data.conns.filter((c) => c.status === "ready").length;
  rows.push({
    key: "gateway",
    label: "App connections",
    detail: `${data.conns.length} connector${data.conns.length === 1 ? "" : "s"}, ${ready} ready · ${external} outside app${external === 1 ? "" : "s"} running`,
    state: "ok",
    ms: 0,
  });
  const connectorRows: ServiceRow[] = data.conns.map((c) => ({
    key: `connector:${c.id}`,
    label: c.name,
    detail: c.status === "ready" ? "connected" : c.lastError ? `${c.status}: ${c.lastError}` : c.status,
    state: c.status === "ready" ? "ok" : c.status === "off" ? "off" : c.status === "pending_auth" ? "warn" : "down",
    ms: null,
  }));

  const running = data.desks.filter((d) => d.status === "running").length;
  const cloudOn = cfg.mode === "onprem" && data.cloud.some((s) => s.enabled && s.allowedUses.length > 0);
  let host: Hardware | null = null;
  if (admin && cfg.mode === "onprem") host = await detectHardware();
  const h = headline(rows);
  const deskHost = await deskHostStatus(ctx);
  return {
    deskHost,
    mode: cfg.mode,
    headline: h.text,
    ok: h.ok,
    model: { name: model.model || null, source: model.label },
    kpis: {
      peopleActiveToday: Number(data.people),
      answersToday: Number(data.answers),
      lastBackup: data.backup ? { at: data.backup.createdAt, location: data.backup.location } : null,
      computersRunning: running,
    },
    services: rows,
    connectors: connectorRows,
    cloudOn,
    cloudUses: cloudOn ? [...new Set(data.cloud.filter((s) => s.enabled).flatMap((s) => s.allowedUses))] : [],
    update: data.update ? { version: data.update.version, status: data.update.status } : null,
    versions: {
      app: pkg.version,
      gitSha: process.env.GIT_SHA ?? null,
      node: process.version,
      ...Object.fromEntries(rows.filter((r) => r.version).map((r) => [r.key, r.version])),
    },
    host,
    hostHidden: cfg.mode === "saas" ? "app.inferazo.com: the server is shared" : admin ? null : "admins only",
  };
}

/**
 * The bot computers' isolation and the desk host's abnormal-behaviour alerts (docs/security/desk-isolation.md), for
 * the admins deskAlertScope allows. Never throws: a desk host that does not answer is shown as down.
 */
async function deskHostStatus(ctx: TenantContext) {
  const scope = deskAlertScope(ctx);
  if (!scope) return null;
  const safety = deskSafety();
  const out: {
    isolation: string;
    refused: string | null;
    unsafeOverride: boolean;
    up: boolean | null;
    running: number | null;
    slots: number | null;
    alerts: DeskHostAlert[];
    error: string | null;
  } = { ...safety, up: null, running: null, slots: null, alerts: [], error: null };
  const local = deskRunner().local;
  if (!(local instanceof HostDeskRunner)) return out;
  try {
    const o = await local.overview();
    out.up = true;
    out.running = Number(o.health?.running ?? 0);
    out.slots = Number(o.health?.slots ?? 0);
    out.alerts = o.alerts
      .filter((a) => scope === "all" || a.tenantId === ctx.tenantId)
      .slice(-50)
      .reverse();
  } catch (e) {
    out.up = false;
    out.error = (e as Error).message.slice(0, 200);
  }
  return out;
}
