import type http from "node:http";
import {
  BotBroker,
  BotWorker,
  createRun,
  InProcessSandbox,
  normaliseBot,
  RoutinesGateway,
  routineGate,
  StubGateway,
} from "@inferazo/bots";
import { loadConfig } from "@inferazo/core";
import {
  botRuns,
  bots,
  budgetBlock,
  createDb,
  type Db,
  PgSpendMeter,
  periodEnd,
  periodStart,
  withTenant,
} from "@inferazo/db";
import {
  type ChatProvider,
  chatWithUsage,
  meteredChat,
  SpendCapReachedError,
  SpendLimitReachedError,
} from "@inferazo/models";
import { and, eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { T } from "./env";
import { type FakeAgentLlm, startFakeAgentLlm } from "./fake-agent-llm";

/**
 * Spending limits on the real database (app role, RLS on): reservations so parallel calls cannot overshoot, day and
 * month periods on the workspace's clock, warnings at 80% and stops at 100%, the trial cap unchanged, local models
 * at cost 0 (never limited, still counted), and a bot run that hits its limit ending as "paused: budget".
 */
let app: { db: Db; pool: pg.Pool };
let owner: pg.Client;
let calls = 0;

/** A provider that answers after a short wait and reports `cost` (OpenRouter's returned cost). */
function provider(cost: number, kind = "openrouter"): ChatProvider {
  return {
    kind,
    chat: async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 15));
      return {
        id: `gen-${calls}`,
        text: "ok",
        model: kind === "openrouter" ? "qwen/qwen4-35b-a3b" : "local-qwen",
        provider: "Fake",
        usage: { promptTokens: 10, completionTokens: 5, costUsd: kind === "openrouter" ? cost : null },
      };
    },
  } as unknown as ChatProvider;
}

async function tenant(id: string, opts: { plan?: string; cap?: number | null; tz?: string } = {}) {
  await owner.query(
    "insert into organization (id, name, slug, created_at) values ($1, $1, $1, now()) on conflict do nothing",
    [id],
  );
  await owner.query(
    `insert into tenant_settings (tenant_id, plan, spend_cap_usd, timezone) values ($1, $2, $3, $4)
     on conflict (tenant_id) do update set plan = $2, spend_cap_usd = $3, timezone = $4, spent_usd = 0, reserved_usd = 0`,
    [id, opts.plan ?? "onprem", opts.cap ?? null, opts.tz ?? null],
  );
  await owner.query("delete from spend_limits where tenant_id = $1", [id]);
}

async function limit(tenantId: string, scope: string, scopeId: string, period: string, usd: number, email = false) {
  const id = crypto.randomUUID();
  await owner.query(
    "insert into spend_limits (id, tenant_id, scope, scope_id, period, limit_usd, email_warning) values ($1,$2,$3,$4,$5,$6,$7)",
    [id, tenantId, scope, scopeId, period, usd, email],
  );
  return id;
}

const req = { messages: [{ role: "user" as const, content: "q" }], maxTokens: 10 };
// Estimate = 10 tokens x 0.03 = $0.30 per call; each call costs $0.30.
const pricing = { prompt: 0, completion: 0.03 };

beforeAll(async () => {
  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_unit") });
  await owner.connect();
  app = createDb(T.appUrl("iz_unit"), 12);
});
afterAll(async () => {
  await owner.end();
  await app.pool.end();
});

describe("spending limits (Postgres meter)", () => {
  it("parallel calls cannot overshoot a bot's daily limit: reservations are serialised per workspace", async () => {
    await tenant("lim-1");
    const lid = await limit("lim-1", "bot", "bot-a", "day", 1);
    calls = 0;
    const opts = {
      provider: provider(0.3),
      meter: new PgSpendMeter(app.db),
      tenantId: "lim-1",
      pricing,
      who: { botId: "bot-a" },
    };
    const results = await Promise.allSettled(Array.from({ length: 12 }, () => meteredChat(opts, req)));
    const ok = results.filter((r) => r.status === "fulfilled").length;
    expect(ok).toBe(3); // 3 x 0.30 = 0.90; a 4th reservation would pass $1
    expect(calls).toBe(3);
    for (const r of results.filter((r) => r.status === "rejected"))
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(SpendLimitReachedError);
    const c = await owner.query("select spent_usd, reserved_usd from spend_counters where limit_id = $1", [lid]);
    expect(c.rows).toHaveLength(1);
    expect(Number(c.rows[0].spent_usd)).toBeCloseTo(0.9, 8);
    expect(Number(c.rows[0].reserved_usd)).toBe(0);
    // Usage rows carry the bot, and another bot is not limited by this one's limit.
    const u = await owner.query("select count(*)::int n from model_usage where tenant_id='lim-1' and bot_id='bot-a'");
    expect(u.rows[0].n).toBe(3);
    await meteredChat({ ...opts, who: { botId: "bot-b" } }, req);
    // The 80% warning was recorded once, with its activity entry.
    const a = await owner.query("select level from spend_alerts where limit_id = $1 order by level", [lid]);
    expect(a.rows.map((r) => r.level)).toEqual(["stopped", "warning"]);
    const act = await owner.query(
      "select action from activity_log where tenant_id='lim-1' and action like 'spend.%' order by action",
    );
    expect(act.rows.map((r) => r.action)).toEqual(["spend.limit_reached", "spend.warning"]);
  });

  it("a person's monthly limit applies to that person only and says when it resets", async () => {
    await tenant("lim-2", { tz: "Africa/Nairobi" });
    await limit("lim-2", "person", "user-1", "month", 0.5);
    const meter = new PgSpendMeter(app.db, () => new Date("2026-12-31T20:30:00Z")); // 23:30 in Nairobi
    const opts = { provider: provider(0.3), meter, tenantId: "lim-2", pricing, who: { userId: "user-1" } };
    await meteredChat(opts, req);
    const e = await meteredChat(opts, req).catch((x) => x);
    expect(e).toBeInstanceOf(SpendLimitReachedError);
    expect(e).toBeInstanceOf(SpendCapReachedError); // every existing 402 handler still catches it
    expect(e.message).toBe(
      "Paused: budget. Your monthly spending limit ($0.50) is reached; it resets 2026-12-31 21:00 UTC.",
    );
    await meteredChat({ ...opts, who: { userId: "user-2" } }, req);
  });

  it("a new day and a new month start from zero, on the workspace's clock", async () => {
    await tenant("lim-3", { tz: "America/New_York" });
    await limit("lim-3", "workspace", "", "day", 0.5);
    let now = new Date("2027-01-15T04:00:00Z"); // 23:00 on the 14th in New York
    const meter = new PgSpendMeter(app.db, () => now);
    const opts = { provider: provider(0.3), meter, tenantId: "lim-3", pricing };
    await meteredChat(opts, req);
    await expect(meteredChat(opts, req)).rejects.toBeInstanceOf(SpendLimitReachedError);
    expect(await withTenant(app.db, "lim-3", (tx) => budgetBlock(tx, "lim-3", {}, now))).toBeNull(); // 0.30 < 0.50
    now = new Date("2027-01-15T05:30:00Z"); // 00:30 on the 15th in New York: a new day
    await meteredChat(opts, req);
    const starts = await owner.query(
      "select period_start from spend_counters where tenant_id='lim-3' order by period_start",
    );
    expect(starts.rows.map((r) => r.period_start)).toEqual(["2027-01-14", "2027-01-15"]);

    expect(periodStart("month", new Date("2027-02-01T03:00:00Z"), "America/New_York")).toBe("2027-01-01");
    expect(periodStart("month", new Date("2027-02-01T06:00:00Z"), "America/New_York")).toBe("2027-02-01");
    expect(periodEnd("month", "2027-01-01", "America/New_York").toISOString()).toBe("2027-02-01T05:00:00.000Z");
    expect(periodEnd("day", "2027-03-13", "America/New_York").toISOString()).toBe("2027-03-14T05:00:00.000Z");
    expect(periodEnd("day", "2027-03-14", "America/New_York").toISOString()).toBe("2027-03-15T04:00:00.000Z"); // DST
  });

  it("leaves Inferazo Cloud's $2 cap as it was: the cap still refuses first", async () => {
    await tenant("lim-4", { plan: "trial", cap: 2 });
    await limit("lim-4", "bot", "bot-a", "month", 100);
    const opts = {
      provider: provider(0.75),
      meter: new PgSpendMeter(app.db),
      tenantId: "lim-4",
      fallbackReserveUsd: 0.001,
      who: { botId: "bot-a" },
    };
    calls = 0;
    await meteredChat(opts, req);
    await meteredChat(opts, req);
    await meteredChat(opts, req);
    const e = await meteredChat(opts, req).catch((x) => x);
    expect(e).toBeInstanceOf(SpendCapReachedError);
    expect(e).not.toBeInstanceOf(SpendLimitReachedError);
    expect(calls).toBe(3);
    const r = await owner.query("select spent_usd, reserved_usd from tenant_settings where tenant_id='lim-4'");
    expect(Number(r.rows[0].spent_usd)).toBeCloseTo(2.25, 6);
    expect(Number(r.rows[0].reserved_usd)).toBe(0);
    expect(await withTenant(app.db, "lim-4", (tx) => budgetBlock(tx, "lim-4", { botId: "bot-a" }))).toMatch(
      /\$2\.00.* is used up/,
    );
  });

  it("on-prem local models cost nothing, are never limited, and still show tokens and time", async () => {
    await tenant("lim-5");
    await limit("lim-5", "workspace", "", "day", 0.01);
    // The workspace's paid limit is used up...
    await owner.query(
      "insert into spend_counters (tenant_id, limit_id, period_start, spent_usd) select tenant_id, id, $2, 0.02 from spend_limits where tenant_id=$1",
      ["lim-5", periodStart("day", new Date(), "UTC")],
    );
    const meter = new PgSpendMeter(app.db);
    await expect(
      chatWithUsage({ provider: provider(0.3), meter, tenantId: "lim-5", pricing, metered: true }, req),
    ).rejects.toBeInstanceOf(SpendLimitReachedError);
    // ...but the server's own model still answers, recorded at $0 with its time.
    const r = await chatWithUsage(
      { provider: provider(0, "local"), meter, tenantId: "lim-5", metered: false, who: { userId: "user-9" } },
      req,
    );
    expect(r.text).toBe("ok");
    const u = await owner.query(
      "select source_kind, cost_usd, prompt_tokens, completion_tokens, duration_ms, user_id from model_usage where tenant_id='lim-5'",
    );
    expect(u.rows).toHaveLength(1);
    expect(u.rows[0]).toMatchObject({
      source_kind: "local",
      prompt_tokens: 10,
      completion_tokens: 5,
      user_id: "user-9",
    });
    expect(Number(u.rows[0].cost_usd)).toBe(0);
    expect(u.rows[0].duration_ms).toBeGreaterThanOrEqual(10);
    const s = await owner.query("select spent_usd from tenant_settings where tenant_id='lim-5'");
    expect(Number(s.rows[0].spent_usd)).toBe(0);
  });
});

describe("a bot that reaches its limit", () => {
  let llm: FakeAgentLlm;
  let server: http.Server;
  let worker: BotWorker;
  const TEN = "lim-bot";

  beforeAll(async () => {
    await tenant(TEN, { plan: "paid" });
    llm = await startFakeAgentLlm();
    const cfg = {
      ...loadConfig(),
      mode: "saas" as const,
      openrouter: {
        apiKey: "test-key-not-real",
        baseUrl: `${llm.url}/api/v1`,
        defaultModel: "qwen/qwen4-35b-a3b",
        altModel: "google/gemma-4-26b-a4b-it",
      },
    };
    const broker = new BotBroker({
      db: app.db,
      config: cfg as any,
      gateway: new RoutinesGateway(app.db, new StubGateway()),
      meter: new PgSpendMeter(app.db),
    });
    server = await broker.listen(0, "127.0.0.1");
    worker = new BotWorker({
      db: app.db,
      broker,
      sandbox: new InProcessSandbox(),
      brokerUrlForSandbox: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
  });
  afterAll(async () => {
    server?.close();
    await llm?.close();
  });

  it("stops as paused: budget with the reason, and its routines then skip with that reason", async () => {
    const b = normaliseBot({ name: "Budget Bot", instructions: "Say hi.", scopes: {} });
    const [bot] = await withTenant(app.db, TEN, (tx) =>
      tx
        .insert(bots)
        .values({ id: crypto.randomUUID(), tenantId: TEN, createdBy: "u1", ...b } as any)
        .returning(),
    );
    // First a run that fits: it is recorded against the bot and its person.
    const ok = await withTenant(app.db, TEN, (tx) =>
      createRun(tx, TEN, { botId: bot!.id, trigger: "manual", input: "hi", createdBy: "u1" }),
    );
    await worker.drain();
    const usage = await owner.query("select bot_id, user_id, run_id from model_usage where tenant_id = $1", [TEN]);
    expect(usage.rows[0]).toEqual({ bot_id: bot!.id, user_id: "u1", run_id: ok.id });

    // A limit below one call's reservation: the next run's first model call is refused.
    await limit(TEN, "bot", bot!.id, "day", 0.0001);
    const r = await withTenant(app.db, TEN, (tx) =>
      createRun(tx, TEN, { botId: bot!.id, trigger: "manual", input: "hi", createdBy: "u1" }),
    );
    await worker.drain();
    const [run] = await withTenant(app.db, TEN, (tx) =>
      tx
        .select()
        .from(botRuns)
        .where(and(eq(botRuns.tenantId, TEN), eq(botRuns.id, r.id))),
    );
    expect(run!.status).toBe("paused_budget");
    expect(run!.error).toMatch(/^Paused: budget\. This bot's daily spending limit \(\$0\.00\) is reached/);
    expect(run!.finishedAt).not.toBeNull();

    // Spent is past the limit now (the first run cost $0.0001+): a routine of this bot is skipped, not started.
    await owner.query("update spend_counters set spent_usd = 1 where tenant_id = $1", [TEN]);
    const gate = await withTenant(app.db, TEN, (tx) => routineGate(tx, TEN, { id: "r", botId: bot!.id }));
    expect(gate?.status).toBe("budget");
    expect(gate?.reason).toMatch(/^Out of budget\. This bot's daily spending limit/);
  });
});
