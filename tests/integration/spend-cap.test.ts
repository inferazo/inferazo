import { createDb, type Db, PgSpendMeter } from "@inferazo/db";
import { createOpenRouterProvider, type FetchLike, meteredChat, SpendCapReachedError } from "@inferazo/models";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { T } from "./env";

let app: { db: Db; pool: pg.Pool };
let owner: pg.Client;
let calls = 0;

function providerCosting(cost: number) {
  const fetch: FetchLike = async () => {
    calls++;
    await new Promise((r) => setTimeout(r, 20));
    return new Response(
      JSON.stringify({
        model: "qwen/qwen4-35b-a3b",
        choices: [{ message: { content: "ok" } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, cost },
      }),
    );
  };
  return createOpenRouterProvider({ apiKey: "k", defaultModel: "qwen/qwen4-35b-a3b", fetch });
}

async function tenant(id: string, cap: number) {
  await owner.query(
    "insert into organization (id, name, slug, created_at) values ($1, $1, $1, now()) on conflict do nothing",
    [id],
  );
  await owner.query(
    "insert into tenant_settings (tenant_id, plan, spend_cap_usd) values ($1, 'trial', $2) on conflict (tenant_id) do update set spend_cap_usd = $2, spent_usd = 0, reserved_usd = 0",
    [id, cap],
  );
}

beforeAll(async () => {
  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_unit") });
  await owner.connect();
  app = createDb(T.appUrl("iz_unit"), 8);
});
afterAll(async () => {
  await owner.end();
  await app.pool.end();
});

describe("spend cap per tenant (Postgres meter)", () => {
  const req = { messages: [{ role: "user" as const, content: "q" }], maxTokens: 10 };

  it("counts OpenRouter's returned cost and refuses once the $2 cap is reached", async () => {
    await tenant("cap-1", 2);
    const opts = {
      provider: providerCosting(0.75),
      meter: new PgSpendMeter(app.db),
      tenantId: "cap-1",
      fallbackReserveUsd: 0.001,
    };
    calls = 0;
    await meteredChat(opts, req);
    await meteredChat(opts, req);
    await meteredChat(opts, req); // 1.50 + small estimate <= 2: allowed; spent becomes 2.25
    await expect(meteredChat(opts, req)).rejects.toBeInstanceOf(SpendCapReachedError);
    expect(calls).toBe(3);
    const r = await owner.query("select spent_usd, reserved_usd from tenant_settings where tenant_id='cap-1'");
    expect(Number(r.rows[0].spent_usd)).toBeCloseTo(2.25, 6);
    expect(Number(r.rows[0].reserved_usd)).toBe(0);
    const u = await owner.query(
      "select count(*)::int n, sum(cost_usd)::float s from model_usage where tenant_id='cap-1'",
    );
    expect(u.rows[0]).toEqual({ n: 3, s: 2.25 });
  });

  it("concurrent requests cannot overshoot the cap (reservations are serialised)", async () => {
    await tenant("cap-2", 1);
    calls = 0;
    const opts = {
      provider: providerCosting(0.3),
      meter: new PgSpendMeter(app.db),
      tenantId: "cap-2",
      pricing: { prompt: 0, completion: 0.03 }, // estimate = 10 tokens * 0.03 = 0.30
    };
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => meteredChat(opts, req)));
    const ok = results.filter((r) => r.status === "fulfilled").length;
    expect(ok).toBe(3);
    expect(calls).toBe(3);
    const r = await owner.query("select spent_usd from tenant_settings where tenant_id='cap-2'");
    expect(Number(r.rows[0].spent_usd)).toBeLessThanOrEqual(1);
  });

  it("one tenant's spend never counts against another", async () => {
    await tenant("cap-3", 1);
    await tenant("cap-4", 1);
    const p = providerCosting(1);
    await meteredChat({ provider: p, meter: new PgSpendMeter(app.db), tenantId: "cap-3" }, req);
    await expect(meteredChat({ provider: p, meter: new PgSpendMeter(app.db), tenantId: "cap-3" }, req)).rejects.toThrow(
      SpendCapReachedError,
    );
    await meteredChat({ provider: p, meter: new PgSpendMeter(app.db), tenantId: "cap-4" }, req);
  });
});
