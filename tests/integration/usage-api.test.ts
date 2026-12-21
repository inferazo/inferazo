import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { bots, createDb, type Db, modelUsage, periodStart, spendAlerts, spendCounters, withTenant } from "@inferazo/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { type Client, newTenant, signIn } from "./helpers";

/**
 * The Usage page's API and spending limits over HTTP (saas server, Inferazo Cloud): admins see everything by bot,
 * person, model and day with CSV; members see their own; the trial's $2 cap is shown and fixed; bot and person limits
 * can be set; alerts show in the app and are emailed when the limit says so. Tenant B sees none of it.
 */
const env = inject("saas");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;

let A: Client;
let B: Client;
let member: Client;
let tenantA = "";
let memberId = "";
let adminId = "";
let botId = "";
let app: { db: Db; pool: import("pg").Pool };

beforeAll(async () => {
  ({ c: A, tenantId: tenantA } = await newTenant(base, outbox, "ann@usage-a.example", "Usage A"));
  ({ c: B } = await newTenant(base, outbox, "bob@usage-b.example", "Usage B"));
  await A.json("POST", "/api/admin/invitations", { email: "mo@usage-a.example", role: "member" }, 201);
  member = await signIn(base, outbox, "mo@usage-a.example");
  const { invitations, me } = await A.json("GET", "/api/admin/members");
  await member.json("POST", "/api/invitations/accept", { id: invitations[0].id });
  adminId = me;
  memberId = (await A.json("GET", "/api/admin/members")).members.find(
    (m: any) => m.email === "mo@usage-a.example",
  ).userId;
  app = createDb(env.DATABASE_URL as string, 2);
  const [b] = await withTenant(app.db, tenantA, (tx) =>
    tx
      .insert(bots)
      .values({ id: crypto.randomUUID(), tenantId: tenantA, name: "Reporter", instructions: "x", createdBy: adminId })
      .returning(),
  );
  botId = b!.id;
  const day = (d: number) => new Date(Date.now() - d * 86_400_000);
  const row = (o: Partial<typeof modelUsage.$inferInsert>) => ({
    id: crypto.randomUUID(),
    tenantId: tenantA,
    sourceKind: "openrouter",
    model: "qwen/qwen4-35b-a3b",
    promptTokens: 100,
    completionTokens: 20,
    costUsd: 0.01,
    ...o,
  });
  await withTenant(app.db, tenantA, (tx) =>
    tx.insert(modelUsage).values([
      row({ botId, runId: "run-1", createdAt: day(1), durationMs: 1500 }),
      row({ botId, runId: "run-1", createdAt: day(1), durationMs: 500 }),
      row({ userId: adminId, createdAt: day(2), costUsd: 0.02 }),
      row({ userId: memberId, createdAt: day(2), model: "google/gemma-4-26b-a4b-it", costUsd: 0.005 }),
      row({ userId: memberId, createdAt: day(40) }), // outside the default 30 days
    ]),
  );
});
afterAll(async () => {
  await app?.pool.end();
});

describe("usage report", () => {
  it("admins see the workspace by bot, person, model and day, with the trial's cap and what is left", async () => {
    const r = await A.json("GET", "/api/usage");
    expect(r.scope).toBe("workspace");
    expect(r.totals).toMatchObject({ calls: 4, promptTokens: 400, completionTokens: 80 });
    expect(r.totals.costUsd).toBeCloseTo(0.045, 6);
    expect(r.totals.modelSeconds).toBe(2);
    expect(r.trial).toMatchObject({ capUsd: 2 });
    expect(r.trial.leftUsd).toBeLessThanOrEqual(2);
    expect(r.byBot.find((x: any) => x.botId === botId)).toMatchObject({ name: "Reporter", calls: 2 });
    expect(r.byBot.find((x: any) => x.botId === null).calls).toBe(2);
    expect(r.byPerson.find((x: any) => x.userId === memberId)).toMatchObject({ calls: 1 });
    expect(r.byModel.map((m: any) => m.model).sort()).toEqual(["google/gemma-4-26b-a4b-it", "qwen/qwen4-35b-a3b"]);
    expect(r.byModel.every((m: any) => m.paid)).toBe(true);
    expect(r.byDay).toHaveLength(2);
    // Narrowed to the bot.
    const one = await A.json("GET", `/api/usage?bot=${botId}`);
    expect(one.totals.calls).toBe(2);
    // A longer range takes in the older call.
    const from = new Date(Date.now() - 60 * 86_400_000).toISOString();
    expect((await A.json("GET", `/api/usage?from=${from}`)).totals.calls).toBe(5);
    await A.json("GET", "/api/usage?from=2027-01-02&to=2027-01-01", undefined, 400);
  });

  it("members see only their own use, whatever they ask for; other workspaces see nothing", async () => {
    const r = await member.json("GET", `/api/usage?person=${adminId}`);
    expect(r.scope).toBe("own");
    expect(r.totals.calls).toBe(1);
    expect(r.byPerson.map((p: any) => p.userId)).toEqual([memberId]);
    expect(r.bots).toEqual([]);
    expect((await B.json("GET", "/api/usage")).totals.calls).toBe(0);
  });

  it("exports the range as CSV, one line per day, bot, person and model", async () => {
    const res = await A.get("/api/usage/export");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/csv/);
    expect(res.headers.get("content-disposition")).toMatch(/attachment; filename="usage-/);
    const lines = (await res.text()).trim().split("\n");
    expect(lines[0]).toBe(
      "date (UTC),bot,person,model,source,calls,runs,prompt_tokens,completion_tokens,cost_usd,model_seconds",
    );
    expect(lines).toHaveLength(4);
    expect(lines.find((l) => l.includes("Reporter"))).toMatch(/,2,1,200,40,0\.020000,2\.0$/);
    expect(lines.some((l) => l.includes("mo@usage-a.example"))).toBe(true);
  });
});

describe("spending limits", () => {
  let limitId = "";
  it("the trial cap is fixed; admins add bot and person limits; members cannot", async () => {
    await A.json("PUT", "/api/usage/limits", { scope: "workspace", period: "month", limitUsd: 5 }, 409);
    await member.json("PUT", "/api/usage/limits", { scope: "bot", scopeId: botId, period: "day", limitUsd: 1 }, 403);
    await A.json("PUT", "/api/usage/limits", { scope: "bot", scopeId: "nope", period: "day", limitUsd: 1 }, 400);
    await A.json("PUT", "/api/usage/limits", { scope: "bot", scopeId: botId, period: "week", limitUsd: 1 }, 400);
    await A.json("PUT", "/api/usage/limits", { scope: "bot", scopeId: botId, period: "day", limitUsd: 0 }, 400);
    const r = await A.json("PUT", "/api/usage/limits", {
      scope: "bot",
      scopeId: botId,
      period: "day",
      limitUsd: 1,
      emailWarning: true,
    });
    limitId = r.limit.id;
    // Setting it again changes it (one limit per bot and period).
    await A.json("PUT", "/api/usage/limits", {
      scope: "bot",
      scopeId: botId,
      period: "day",
      limitUsd: 2,
      emailWarning: true,
    });
    await A.json("PUT", "/api/usage/limits", { scope: "person", scopeId: memberId, period: "month", limitUsd: 3 });
    const l = await A.json("GET", "/api/usage/limits");
    expect(l.trial).toMatchObject({ capUsd: 2 });
    expect(l.limits.map((x: any) => [x.scope, x.scopeName, x.period, x.limitUsd])).toEqual([
      ["bot", "Reporter", "day", 2],
      ["person", expect.any(String), "month", 3],
    ]);
    // Members see the workspace's limits and their own (not other people's).
    expect((await member.json("GET", "/api/usage/limits")).canEdit).toBe(false);
    expect((await B.json("GET", "/api/usage/limits")).limits).toEqual([]);
  });

  it("shows this period's use and an 80% warning in the app, and emails admins once", async () => {
    const start = periodStart("day", new Date(), "UTC");
    await withTenant(app.db, tenantA, async (tx) => {
      await tx.insert(spendCounters).values({ tenantId: tenantA, limitId, periodStart: start, spentUsd: 1.7 });
      await tx.insert(spendAlerts).values({
        id: crypto.randomUUID(),
        tenantId: tenantA,
        limitId,
        periodStart: start,
        level: "warning",
        scope: "bot",
        scopeId: botId,
        period: "day",
        limitUsd: 2,
        spentUsd: 1.7,
        email: true,
      });
    });
    const l = await A.json("GET", "/api/usage/limits");
    const row = l.limits.find((x: any) => x.id === limitId);
    expect(row).toMatchObject({ spentUsd: 1.7, status: "warning" });
    expect(l.alerts.map((a: any) => a.text)).toEqual([
      "Reporter's daily spending is over 80% of its $2.00 limit ($1.70 used).",
    ]);
    const mails = async () =>
      readdirSync(outbox)
        .sort()
        .flatMap((f) => {
          try {
            return [JSON.parse(readFileSync(path.join(outbox, f), "utf8"))];
          } catch {
            return []; // a mail being written right now
          }
        })
        .filter((m) => /spending at 80%/.test(m.subject ?? ""));
    let got: any[] = [];
    for (let i = 0; i < 120 && !got.length; i++) {
      await new Promise((r) => setTimeout(r, 250));
      got = await mails();
    }
    expect(got.map((m) => m.to)).toEqual(["ann@usage-a.example"]); // admins only
    expect(got[0].text).toMatch(/Reporter's daily spending is over 80%/);
    await new Promise((r) => setTimeout(r, 1500));
    expect(await mails()).toHaveLength(1);
    const [a] = await withTenant(app.db, tenantA, (tx) =>
      tx.execute<{ emailed: boolean }>(
        sql`select emailed_at is not null as emailed from spend_alerts where limit_id = ${limitId}`,
      ),
    ).then((r) => r.rows);
    expect(a!.emailed).toBe(true);
  });

  it("removes a limit (admins only)", async () => {
    await member.json("DELETE", `/api/usage/limits/${limitId}`, undefined, 403);
    await B.json("DELETE", `/api/usage/limits/${limitId}`, undefined, 404);
    await A.json("DELETE", `/api/usage/limits/${limitId}`);
    expect((await A.json("GET", "/api/usage/limits")).limits.map((x: any) => x.scope)).toEqual(["person"]);
  });
});
