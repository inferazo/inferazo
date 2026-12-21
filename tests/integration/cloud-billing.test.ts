import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type Client, newTenant } from "./helpers";

/**
 * Inferazo Cloud billing over HTTP against the saas server, with the fake payment provider (BILLING_PROVIDER=fake):
 * trial -> subscribe -> entitlements change -> computer-hours run out -> blocked with a message -> top-up ->
 * unblocked; webhook replays, out-of-order events and bad signatures; cancel -> period end -> read-only; export.
 */
const env = inject("saas");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;
const SECRET = env.FAKE_BILLING_SECRET as string;

let C: Client;
let tenant = "";
let owner: pg.Client;

const webhook = (events: unknown[], secret = SECRET) => {
  const body = JSON.stringify(events);
  return fetch(`${base}/api/billing/webhook/fake`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-fake-signature": createHmac("sha256", secret).update(body).digest("hex"),
    },
    body,
  });
};

/** Follow the fake checkout link as the payment provider would after a successful payment. */
async function pay(url: string) {
  const r = await fetch(url, { redirect: "manual" });
  expect(r.status).toBe(303);
  expect(r.headers.get("location")).toContain("/settings/billing");
}

beforeAll(async () => {
  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_saas") });
  await owner.connect();
  ({ c: C, tenantId: tenant } = await newTenant(base, outbox, "cleo@cloud-c.example", "Cloud C"));
});
afterAll(async () => {
  await owner.end();
});

describe("Inferazo Cloud: plans and billing", () => {
  it("the public pricing page and /cloud/start need no sign-in", async () => {
    const p = await fetch(`${base}/pricing`);
    expect(p.status).toBe(200);
    const html = await p.text();
    expect(html).toContain("Personal");
    expect(html).toContain("Your own server");
    const s = await fetch(`${base}/cloud/start`, { redirect: "manual" });
    expect(s.status).toBe(303);
    expect(s.headers.get("location")).toContain("/sign-in?next=");
  });

  it("starts on the trial: no Vault, trial limits", async () => {
    const b = await C.json("GET", "/api/billing");
    expect(b).toMatchObject({ hosted: true, plan: "trial", access: { level: "full" } });
    expect(b.limits.vault).toBe(false);
    const v = await C.req("POST", "/api/vault", { kind: "secret", name: "Acct", value: "123" });
    expect(v.status).toBe(403);
  });

  it("subscribe through checkout: the plan, its AI allowance and the Vault switch on", async () => {
    const { url } = await C.json("POST", "/api/billing/checkout", { plan: "personal", interval: "month" });
    expect(url).toContain("/api/billing/fake/checkout?t=");
    await pay(url);
    const b = await C.json("GET", "/api/billing");
    expect(b).toMatchObject({ plan: "personal", access: { level: "full", status: "active" }, hasSubscription: true });
    expect(b.usage.ai.capUsd).toBe(6);
    expect(b.usage.computer.hoursIncluded).toBe(30);
    await C.json("POST", "/api/vault", { kind: "secret", name: "Acct", value: "123" }, 201);
  });

  it("computer-hours used up: a new task is refused with the upgrade link; a top-up unblocks it", async () => {
    // The billing month started 2 days ago and 31 hours are already used in it.
    const start = new Date(Date.now() - 2 * 86_400_000);
    await owner.query("update tenant_settings set period_start = $2 where tenant_id = $1", [tenant, start]);
    await owner.query(
      `insert into computer_sessions (id, tenant_id, computer_id, bot_id, task, status, started_by, created_at, finished_at)
       values ('it-used', $1, 'it-pc', 'it-bot', 'x', 'done', 'u', $2, $3)`,
      [tenant, new Date(start.getTime() + 60_000), new Date(start.getTime() + 60_000 + 31 * 3_600_000)],
    );
    await new Promise((r) => setTimeout(r, 5_200)); // the web app caches a workspace's plan for 5 s
    const used = await C.json("GET", "/api/billing");
    expect(used.usage.computer.exhausted).toBe(true);
    const r = await C.req("POST", "/api/computer-sessions", { task: "Open example.com" });
    expect(r.status).toBe(402);
    const e = await r.json();
    expect(e.code).toBe("computer_hours_used_up");
    expect(e.error).toContain("/settings/billing");

    const { url } = await C.json("POST", "/api/billing/topup", { pack: "hours20" });
    await pay(url);
    const after = await C.json("GET", "/api/billing");
    expect(after.usage.computer.hoursTopups).toBe(20);
    expect(after.usage.computer.exhausted).toBe(false);
    const again = await C.req("POST", "/api/computer-sessions", { task: "Open example.com" });
    expect(again.status).not.toBe(402);
    await owner.query("delete from computer_sessions where tenant_id = $1", [tenant]);
  });

  it("webhooks: a bad signature is 401, a replay applies once, an older event changes nothing", async () => {
    expect((await webhook([{ id: "x" }], "wrong-secret")).status).toBe(401);
    const now = Date.now();
    const renew = {
      id: "evt-renew-1",
      kind: "subscription",
      type: "subscription.updated",
      occurredAt: new Date(now).toISOString(),
      tenantId: tenant,
      plan: "pro",
      status: "active",
      periodStart: new Date(now).toISOString(),
      periodEnd: new Date(now + 30 * 86_400_000).toISOString(),
    };
    const first = await (await webhook([renew])).json();
    expect(first.received[0].outcome).toBe("applied");
    const replay = await (await webhook([renew])).json();
    expect(replay.received[0].outcome).toBe("duplicate");
    const stale = await (
      await webhook([{ ...renew, id: "evt-old", plan: "personal", occurredAt: new Date(now - 60_000).toISOString() }])
    ).json();
    expect(stale.received[0].outcome).toBe("ignored_old");
    const b = await C.json("GET", "/api/billing");
    expect(b.plan).toBe("pro");
    expect(b.usage.ai).toMatchObject({ usedUsd: 0, capUsd: 24 });
    const n = await owner.query("select count(*)::int as n from billing_events where event_id = 'evt-renew-1'");
    expect(n.rows[0].n).toBe(1);
  });

  it("cancel keeps access to the period end; after it the workspace is read-only, export still works", async () => {
    await C.json("POST", "/api/billing/cancel", {});
    expect((await C.json("GET", "/api/billing")).cancelAtPeriodEnd).toBe(true);
    const ended = await (
      await webhook([
        {
          id: "evt-cancel-1",
          kind: "subscription",
          type: "subscription.cancelled",
          occurredAt: new Date(Date.now() + 1000).toISOString(),
          tenantId: tenant,
          status: "canceled",
          periodEnd: new Date(Date.now() - 1000).toISOString(),
        },
      ])
    ).json();
    expect(ended.received[0].outcome).toBe("applied");
    const b = await C.json("GET", "/api/billing");
    expect(b.access).toMatchObject({ level: "read_only", code: "plan_ended" });
    const ask = await C.req("POST", "/api/ask", { question: "x" });
    expect(ask.status).toBe(402);
    expect((await ask.json()).code).toBe("plan_ended");
    const exp = await C.req("POST", "/api/workspace/export", {});
    expect(exp.status).toBe(200);
    expect(exp.headers.get("content-type")).toBe("application/zip");
    const zip = new Uint8Array(await exp.arrayBuffer());
    expect([zip[0], zip[1]]).toEqual([0x50, 0x4b]);
    const text = Buffer.from(zip).toString("latin1");
    expect(text).toContain("tables/bots.json");
    expect(text).toContain("README.txt");
    expect(text).not.toContain('123"}');
  });

  it("account deletion waits 30 days and can be undone", async () => {
    expect((await C.req("POST", "/api/workspace/delete", { confirm: "wrong" })).status).toBe(400);
    const d = await C.json("POST", "/api/workspace/delete", { confirm: "Cloud C" });
    const days = (new Date(d.deleteAfter).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    await C.json("DELETE", "/api/workspace/delete");
    const r = await owner.query("select delete_after from tenant_settings where tenant_id = $1", [tenant]);
    expect(r.rows[0].delete_after).toBeNull();
  });

  it("a trial ending in 2 days gets one reminder email", async () => {
    const { c: D, tenantId: t2 } = await newTenant(base, outbox, "dora@cloud-d.example", "Cloud D");
    expect(D).toBeTruthy();
    await owner.query("update tenant_settings set trial_ends_at = now() + interval '2 days' where tenant_id = $1", [
      t2,
    ]);
    const end = Date.now() + 30_000;
    let found: string[] = [];
    while (Date.now() < end && found.length === 0) {
      await new Promise((r) => setTimeout(r, 500));
      found = readdirSync(outbox)
        .map((f) => readFileSync(path.join(outbox, f), "utf8"))
        .filter((m) => m.includes("dora@cloud-d.example") && m.includes("trial ends"));
    }
    expect(found).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 1500));
    const again = readdirSync(outbox)
      .map((f) => readFileSync(path.join(outbox, f), "utf8"))
      .filter((m) => m.includes("dora@cloud-d.example") && m.includes("trial ends"));
    expect(again).toHaveLength(1);
  });
});
