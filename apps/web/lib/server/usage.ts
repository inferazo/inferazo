import { loadConfig } from "@inferazo/core";
import { botRuns, bots, getDb, member, modelUsage, type Tx, tenantSettings, user, withTenant } from "@inferazo/db";
import { and, eq, gte, lt, sql } from "drizzle-orm";
import { isAdmin } from "./bots";
import type { TenantContext } from "./context";
import { HttpError } from "./http";
import { db } from "./services";

/**
 * The Usage page (S.usage): runs, tokens, model time and cost by bot, person, model and day over a date range.
 * Admins see the whole workspace (and may narrow to one bot or person); members see only their own calls and runs.
 * Every model call is in model_usage: metered calls with their cost, local models (on-prem) at cost 0 with their
 * tokens and time, so an office with its own GPU sees tokens and GPU time instead of money.
 */
export interface UsageQuery {
  from: Date;
  to: Date;
  botId?: string | null;
  userId?: string | null;
}

const MAX_DAYS = 400;

export function parseUsageQuery(u: URL, now = new Date()): UsageQuery {
  const to = u.searchParams.get("to") ? new Date(u.searchParams.get("to")!) : now;
  const from = u.searchParams.get("from")
    ? new Date(u.searchParams.get("from")!)
    : new Date(to.getTime() - 30 * 86_400_000);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to)
    throw new HttpError(400, "Give from and to as dates, from before to");
  if (to.getTime() - from.getTime() > MAX_DAYS * 86_400_000) throw new HttpError(400, `At most ${MAX_DAYS} days`);
  const id = (k: string) => {
    const v = u.searchParams.get(k);
    if (v && !/^[A-Za-z0-9_-]{1,128}$/.test(v)) throw new HttpError(400, `Bad ${k}`);
    return v || null;
  };
  return { from, to, botId: id("bot"), userId: id("person") };
}

/** Sources that cost nothing here (the server's own models). Anything else that cost money is "paid". */
export const isPaidSource = (kind: string, cost: number) => kind === "openrouter" || cost > 0;

interface Agg {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  modelSeconds: number;
}

/** People of the workspace with their names, for labels (auth tables have no tenant column). */
async function people(tenantId: string) {
  return getDb(loadConfig().databaseUrl)
    .select({ id: member.userId, name: user.name, email: user.email })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(eq(member.organizationId, tenantId));
}

function scopeFor(ctx: TenantContext, q: UsageQuery): UsageQuery {
  // Members see their own use only, whatever they ask for.
  return isAdmin(ctx) ? q : { ...q, userId: ctx.userId, botId: q.botId ?? null };
}

async function rows(tx: Tx, tenantId: string, q: UsageQuery, tz: string) {
  const where = and(
    eq(modelUsage.tenantId, tenantId),
    gte(modelUsage.createdAt, q.from),
    lt(modelUsage.createdAt, q.to),
    q.botId ? eq(modelUsage.botId, q.botId) : undefined,
    q.userId ? eq(modelUsage.userId, q.userId) : undefined,
  );
  // The zone goes in as a literal: a bound parameter would differ between SELECT and GROUP BY ($1 vs $2), which
  // Postgres refuses. It is checked against the IANA name pattern first.
  const zone = /^[A-Za-z0-9_+\-/]{1,64}$/.test(tz) ? tz : "UTC";
  const day = sql<string>`to_char(${modelUsage.createdAt} at time zone ${sql.raw(`'${zone}'`)}, 'YYYY-MM-DD')`;
  return tx
    .select({
      day,
      botId: modelUsage.botId,
      userId: modelUsage.userId,
      model: modelUsage.model,
      sourceKind: modelUsage.sourceKind,
      calls: sql<number>`count(*)::int`,
      runs: sql<number>`count(distinct ${modelUsage.runId})::int`,
      promptTokens: sql<number>`coalesce(sum(${modelUsage.promptTokens}), 0)::bigint`,
      completionTokens: sql<number>`coalesce(sum(${modelUsage.completionTokens}), 0)::bigint`,
      costUsd: sql<number>`coalesce(sum(${modelUsage.costUsd}), 0)::float8`,
      modelMs: sql<number>`coalesce(sum(${modelUsage.durationMs}), 0)::bigint`,
    })
    .from(modelUsage)
    .where(where)
    .groupBy(day, modelUsage.botId, modelUsage.userId, modelUsage.model, modelUsage.sourceKind);
}

export async function usageReport(ctx: TenantContext, q0: UsageQuery) {
  const q = scopeFor(ctx, q0);
  const mode = loadConfig().mode;
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const [s] = await tx.select().from(tenantSettings).where(eq(tenantSettings.tenantId, ctx.tenantId));
    const tz = s?.timezone || "UTC";
    const raw = await rows(tx, ctx.tenantId, q, tz);
    const botList = await tx.select({ id: bots.id, name: bots.name }).from(bots).where(eq(bots.tenantId, ctx.tenantId));
    const [runs] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(botRuns)
      .where(
        and(
          eq(botRuns.tenantId, ctx.tenantId),
          gte(botRuns.createdAt, q.from),
          lt(botRuns.createdAt, q.to),
          q.botId ? eq(botRuns.botId, q.botId) : undefined,
          q.userId ? eq(botRuns.createdBy, q.userId) : undefined,
        ),
      );
    return { s, tz, raw, botList, runs: runs?.n ?? 0 };
  });
  const ppl = await people(ctx.tenantId);
  const personName = (id: string | null) =>
    id ? ppl.find((p) => p.id === id)?.name || ppl.find((p) => p.id === id)?.email || "Former member" : null;
  const botName = (id: string | null) => (id ? (out.botList.find((b) => b.id === id)?.name ?? "Deleted bot") : null);

  const blank = (): Agg => ({ calls: 0, promptTokens: 0, completionTokens: 0, costUsd: 0, modelSeconds: 0 });
  const add = (a: Agg, r: (typeof out.raw)[number]) => {
    a.calls += r.calls;
    a.promptTokens += Number(r.promptTokens);
    a.completionTokens += Number(r.completionTokens);
    a.costUsd += r.costUsd;
    a.modelSeconds += Number(r.modelMs) / 1000;
  };
  const group = <K extends string>(keyOf: (r: (typeof out.raw)[number]) => K) => {
    const m = new Map<K, Agg & { paidCostUsd: number }>();
    for (const r of out.raw) {
      const k = keyOf(r);
      const a = m.get(k) ?? { ...blank(), paidCostUsd: 0 };
      add(a, r);
      if (isPaidSource(r.sourceKind, r.costUsd)) a.paidCostUsd += r.costUsd;
      m.set(k, a);
    }
    return m;
  };
  const total = blank();
  for (const r of out.raw) add(total, r);
  const round = <T extends Agg>(a: T) => ({
    ...a,
    costUsd: +a.costUsd.toFixed(6),
    modelSeconds: +a.modelSeconds.toFixed(1),
  });

  const byDay = [...group((r) => r.day)]
    .map(([day, a]) => ({ day, ...round(a) }))
    .sort((a, b) => a.day.localeCompare(b.day));
  const byBot = [...group((r) => r.botId ?? "")].map(([id, a]) => ({
    botId: id || null,
    name: botName(id || null) ?? "Not a bot (Ask, Email, Invoices…)",
    ...round(a),
  }));
  const byPerson = [...group((r) => r.userId ?? "")].map(([id, a]) => ({
    userId: id || null,
    name: personName(id || null) ?? "Scheduled or automatic",
    ...round(a),
  }));
  const models = new Map<string, { model: string; sourceKind: string; paid: boolean } & Agg>();
  for (const r of out.raw) {
    const k = `${r.sourceKind}|${r.model}`;
    const a = models.get(k) ?? { model: r.model, sourceKind: r.sourceKind, paid: false, ...blank() };
    add(a, r);
    a.paid ||= isPaidSource(r.sourceKind, r.costUsd);
    models.set(k, a);
  }
  const byModel = [...models.values()].map(round).sort((a, b) => b.costUsd - a.costUsd || b.calls - a.calls);
  const s = out.s;
  return {
    mode,
    scope: isAdmin(ctx) ? "workspace" : "own",
    from: q.from.toISOString(),
    to: q.to.toISOString(),
    timezone: out.tz,
    filter: { botId: q.botId ?? null, userId: q.userId ?? null },
    totals: {
      ...round(total),
      runs: out.runs,
      paidCostUsd: +byModel
        .filter((m) => m.paid)
        .reduce((n, m) => n + m.costUsd, 0)
        .toFixed(6),
    },
    /** Inferazo Cloud: its fixed cap and what is left (whole trial, not the range). */
    trial:
      s?.plan === "trial" && s.spendCapUsd !== null
        ? {
            capUsd: Number(s.spendCapUsd),
            spentUsd: +Number(s.spentUsd).toFixed(6),
            leftUsd: +Math.max(0, Number(s.spendCapUsd) - Number(s.spentUsd)).toFixed(6),
            endsAt: s.trialEndsAt,
          }
        : null,
    byDay,
    byBot: byBot.sort((a, b) => b.costUsd - a.costUsd || b.calls - a.calls),
    byPerson: byPerson.sort((a, b) => b.costUsd - a.costUsd || b.calls - a.calls),
    byModel,
    bots: isAdmin(ctx) ? out.botList : [],
    people: isAdmin(ctx) ? ppl.map((p) => ({ id: p.id, name: p.name || p.email })) : [],
  };
}

const csvCell = (v: unknown) => {
  const t = v === null || v === undefined ? "" : String(v);
  // Formula injection: a cell starting with = + - @ is opened as text by spreadsheets.
  const safe = /^[=+\-@\t\r]/.test(t) ? `'${t}` : t;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** CSV export of the same range: one line per day, bot, person and model. */
export async function usageCsv(ctx: TenantContext, q0: UsageQuery): Promise<string> {
  const q = scopeFor(ctx, q0);
  const { raw, botList, tz } = await withTenant(db(), ctx.tenantId, async (tx) => {
    const [s] = await tx.select().from(tenantSettings).where(eq(tenantSettings.tenantId, ctx.tenantId));
    const tz = s?.timezone || "UTC";
    return {
      tz,
      raw: await rows(tx, ctx.tenantId, q, tz),
      botList: await tx.select({ id: bots.id, name: bots.name }).from(bots).where(eq(bots.tenantId, ctx.tenantId)),
    };
  });
  const ppl = await people(ctx.tenantId);
  const head = [
    `date (${tz})`,
    "bot",
    "person",
    "model",
    "source",
    "calls",
    "runs",
    "prompt_tokens",
    "completion_tokens",
    "cost_usd",
    "model_seconds",
  ];
  const lines = raw
    .sort((a, b) => a.day.localeCompare(b.day) || a.model.localeCompare(b.model))
    .map((r) =>
      [
        r.day,
        r.botId ? (botList.find((b) => b.id === r.botId)?.name ?? "Deleted bot") : "",
        r.userId ? (ppl.find((p) => p.id === r.userId)?.email ?? "Former member") : "",
        r.model,
        r.sourceKind,
        r.calls,
        r.runs,
        r.promptTokens,
        r.completionTokens,
        r.costUsd.toFixed(6),
        (Number(r.modelMs) / 1000).toFixed(1),
      ]
        .map(csvCell)
        .join(","),
    );
  return `${[head.join(","), ...lines].join("\n")}\n`;
}
