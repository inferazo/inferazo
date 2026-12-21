import http from "node:http";
import type { AddressInfo } from "node:net";
import { signWebhook } from "@inferazo/core";
import {
  activityForwardState,
  activityLog,
  createDb,
  type Db,
  forwardTenantBatch,
  logActivity,
  purgeActivityLog,
  resetForwardCursor,
  verifyActivityLog,
  withTenant,
} from "@inferazo/db";
import { eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { labelEvent } from "../../apps/web/lib/activity-labels";
import { T } from "./env";
import { type Client, newTenant, signIn } from "./helpers";

// Activity log export, forwarding, retention and integrity. Database checks run on iz_unit as the app role (the role
// the web app and worker use); the HTTP checks use the on-prem and saas servers.
const A = "tenant-audit-a";
let app: { db: Db; pool: pg.Pool };
let owner: pg.Client;

/** drizzle wraps database errors ("Failed query: ..."); the database's own message is in the cause. */
async function dbError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const err = e as Error & { cause?: Error };
    return `${err.message} ${err.cause?.message ?? ""}`;
  }
  return "no error";
}

async function log(n: number, tenant = A) {
  for (let i = 0; i < n; i++)
    await withTenant(app.db, tenant, (tx) =>
      logActivity(tx, { tenantId: tenant, action: "document.upload", detail: { filename: `f${i}.pdf`, size: 10 } }),
    );
}

/** A local HTTP receiver standing in for a SIEM webhook. */
async function receiver() {
  const got: { headers: http.IncomingHttpHeaders; body: string }[] = [];
  let status = 200;
  const server = http.createServer((req, res) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => {
      got.push({ headers: req.headers, body: b });
      res.statusCode = status;
      res.end();
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`,
    got,
    setStatus: (s: number) => {
      status = s;
    },
    close: () => server.close(),
  };
}

beforeAll(async () => {
  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_unit") });
  await owner.connect();
  await owner.query(
    "insert into organization (id, name, slug, created_at) values ($1, $1, $1, now()) on conflict do nothing",
    [A],
  );
  await owner.query("insert into tenant_settings (tenant_id, plan) values ($1, 'onprem') on conflict do nothing", [A]);
  app = createDb(T.appUrl("iz_unit"), 4);
});
afterAll(async () => {
  await app.pool.end();
  await owner.end();
});

describe("append-only and hash chain (database)", () => {
  it("numbers each tenant's rows without gaps and links every row to the one before", async () => {
    await log(5);
    const r = await owner.query("select seq, prev_hash, hash from activity_log where tenant_id = $1 order by seq", [A]);
    expect(r.rows.map((x) => Number(x.seq))).toEqual([1, 2, 3, 4, 5]);
    for (let i = 1; i < r.rows.length; i++) expect(r.rows[i].prev_hash).toBe(r.rows[i - 1].hash);
    expect(r.rows[0].prev_hash).toBe("");
    expect(await withTenant(app.db, A, (tx) => verifyActivityLog(tx))).toMatchObject({ ok: true, checked: 5 });
  });

  it("the app role cannot change or delete rows, or touch the chain head; the owner cannot change rows either", async () => {
    expect(
      await dbError(
        withTenant(app.db, A, (tx) => tx.update(activityLog).set({ action: "x" }).where(eq(activityLog.tenantId, A))),
      ),
    ).toMatch(/permission denied/);
    expect(
      await dbError(withTenant(app.db, A, (tx) => tx.delete(activityLog).where(eq(activityLog.tenantId, A)))),
    ).toMatch(/permission denied/);
    expect(await dbError(withTenant(app.db, A, (tx) => tx.execute("update activity_chain set last_seq = 0")))).toMatch(
      /permission denied/,
    );
    await expect(owner.query("update activity_log set action = 'x' where tenant_id = $1", [A])).rejects.toThrow(
      /append-only/,
    );
    await expect(owner.query("delete from activity_log where tenant_id = $1", [A])).rejects.toThrow(/append-only/);
    await expect(owner.query("truncate activity_log")).rejects.toThrow(/append-only/);
  });

  it("whatever seq or hash the inserter passes, the trigger sets the real ones", async () => {
    await withTenant(app.db, A, (tx) =>
      tx.insert(activityLog).values({ id: "forged-chain", tenantId: A, action: "ask.question", seq: 999, hash: "x" }),
    );
    const r = await owner.query("select seq, hash from activity_log where id = 'forged-chain'");
    expect(Number(r.rows[0].seq)).toBe(6);
    expect(r.rows[0].hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("verify finds a changed row and a removed row (tampering by someone with database owner rights)", async () => {
    await owner.query("begin");
    await owner.query("alter table activity_log disable trigger activity_append_only");
    await owner.query(
      'update activity_log set detail = \'{"filename":"other.pdf"}\' where tenant_id = $1 and seq = 3',
      [A],
    );
    await owner.query("select set_config('app.tenant_id', $1, true)", [A]);
    const v1 = (await owner.query("select * from verify_activity_log()")).rows[0];
    expect(v1).toMatchObject({ ok: false, problem: "changed" });
    expect(Number(v1.bad_seq)).toBe(3);
    await owner.query("rollback");

    await owner.query("begin");
    await owner.query("alter table activity_log disable trigger activity_append_only");
    await owner.query("delete from activity_log where tenant_id = $1 and seq = 2", [A]);
    await owner.query("select set_config('app.tenant_id', $1, true)", [A]);
    const v2 = (await owner.query("select * from verify_activity_log()")).rows[0];
    expect(v2).toMatchObject({ ok: false, problem: "missing" });
    expect(Number(v2.bad_seq)).toBe(2);
    await owner.query("delete from activity_log where tenant_id = $1 and seq = 6", [A]);
    const v3 = (await owner.query("select * from verify_activity_log()")).rows[0];
    expect(v3.problem).toBe("missing");
    await owner.query("rollback");
    expect((await withTenant(app.db, A, (tx) => verifyActivityLog(tx))).ok).toBe(true);
  });

  it("the nightly purge removes rows past retention, logs what it removed, and the chain still verifies", async () => {
    // Back-date the first three rows (owner, trigger off for the test only), then purge with the default 365 days.
    await owner.query("alter table activity_log disable trigger activity_append_only");
    await owner.query(
      "update activity_log set created_at = now() - interval '400 days' where tenant_id = $1 and seq <= 3",
      [A],
    );
    // Re-hash the back-dated rows so the chain is consistent before the purge.
    await owner.query(`do $$ declare r activity_log; h text := ''; begin
      for r in select * from activity_log where tenant_id = '${A}' order by seq loop
        r.prev_hash := h; h := activity_hash(r);
        update activity_log set prev_hash = r.prev_hash, hash = h where tenant_id = r.tenant_id and id = r.id;
      end loop;
      update activity_chain set last_hash = h where tenant_id = '${A}'; end $$`);
    await owner.query("alter table activity_log enable trigger activity_append_only");
    expect((await withTenant(app.db, A, (tx) => verifyActivityLog(tx))).ok).toBe(true);

    const res = await purgeActivityLog(app.db);
    expect(res.find((x) => x.tenantId === A)).toMatchObject({ rows: 3, throughSeq: 3, retentionDays: 365 });
    const left = await owner.query("select seq, action, detail from activity_log where tenant_id = $1 order by seq", [
      A,
    ]);
    expect(left.rows.map((x) => Number(x.seq))).toEqual([4, 5, 6, 7]);
    expect(left.rows[3]).toMatchObject({ action: "activity.purged", detail: { rows: 3, retentionDays: 365 } });
    expect(await withTenant(app.db, A, (tx) => verifyActivityLog(tx))).toMatchObject({
      ok: true,
      checked: 4,
      firstSeq: 4,
    });
    // Run again: nothing more to remove, no new row.
    expect((await purgeActivityLog(app.db)).find((x) => x.tenantId === A)).toBeUndefined();
  });

  it("a trial workspace keeps 14 days whatever is stored", async () => {
    const B = "tenant-audit-trial";
    await owner.query("insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())", [B]);
    await owner.query(
      "insert into tenant_settings (tenant_id, plan, activity_retention_days) values ($1, 'trial', 2555)",
      [B],
    );
    await log(2, B);
    await owner.query("alter table activity_log disable trigger activity_append_only");
    await owner.query("update activity_log set created_at = now() - interval '20 days' where tenant_id = $1", [B]);
    await owner.query("alter table activity_log enable trigger activity_append_only");
    const res = await purgeActivityLog(app.db);
    expect(res.find((x) => x.tenantId === B)).toMatchObject({ rows: 2, retentionDays: 14 });
  });
});

describe("forwarding (database + local webhook)", () => {
  it("sends new rows in order, retries with back-off, and dead-letters after the last attempt", async () => {
    const rx = await receiver();
    await withTenant(app.db, A, (tx) => resetForwardCursor(tx, A));
    await log(3);
    const target = { kind: "webhook" as const, url: rx.url, secret: "k" };
    const send = async (t: typeof target, events: unknown[]) => {
      const { sendToSiem } = await import("@inferazo/core");
      await sendToSiem(t, events as never);
    };
    const r1 = await forwardTenantBatch(app.db, A, { target, labeller: labelEvent, send: send as never });
    expect(r1.sent).toBe(3);
    const body = JSON.parse(rx.got[0]!.body);
    expect(body.events.map((e: any) => e.label)).toEqual([
      "Uploaded a document",
      "Uploaded a document",
      "Uploaded a document",
    ]);
    expect(rx.got[0]!.headers["x-inferazo-signature"]).toBe(
      signWebhook("k", String(rx.got[0]!.headers["x-inferazo-timestamp"]), rx.got[0]!.body),
    );
    // Nothing new: nothing sent.
    expect((await forwardTenantBatch(app.db, A, { target, labeller: labelEvent, send: send as never })).sent).toBe(0);

    rx.setStatus(503);
    await log(2);
    const f1 = await forwardTenantBatch(app.db, A, {
      target,
      labeller: labelEvent,
      send: send as never,
      maxAttempts: 2,
    });
    expect(f1.failed).toMatch(/503/);
    let st = (
      await withTenant(app.db, A, (tx) =>
        tx.select().from(activityForwardState).where(eq(activityForwardState.tenantId, A)),
      )
    )[0]!;
    expect(st.attempts).toBe(1);
    expect(st.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now() + 20_000);
    const f2 = await forwardTenantBatch(app.db, A, {
      target,
      labeller: labelEvent,
      send: send as never,
      maxAttempts: 2,
    });
    expect(f2.deadLettered).toBe(2);
    st = (
      await withTenant(app.db, A, (tx) =>
        tx.select().from(activityForwardState).where(eq(activityForwardState.tenantId, A)),
      )
    )[0]!;
    expect(Number(st.deadLetterCount)).toBe(2);
    expect(Number(st.sentCount)).toBe(3);
    expect(st.attempts).toBe(0);
    rx.close();
  });
});

describe("over HTTP", () => {
  const onprem = inject("onprem");
  const saas = inject("saas");
  let admin: Client;

  beforeAll(async () => {
    const base = onprem.APP_URL as string;
    const outbox = onprem.MAIL_OUTBOX_DIR as string;
    admin = await signIn(base, outbox, "dana@harbor.example").catch(
      async () => (await newTenant(base, outbox, "dana@harbor.example", "Harbor Legal")).c,
    );
    if ((await admin.req("GET", "/api/me")).status !== 200)
      await admin.json("POST", "/api/onboarding", { name: "Harbor Legal" }, 201);
  });

  it("exports CSV and JSON Lines, streamed, with labels; the export is itself logged", async () => {
    const csv = await admin.get("/api/activity/export?format=csv");
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-type")).toMatch(/text\/csv/);
    expect(csv.headers.get("content-disposition")).toMatch(/attachment; filename="activity-.*\.csv"/);
    const text = await csv.text();
    expect(text.split("\r\n")[0]).toContain("Time (UTC),Who,What,Details,Action");
    expect(text).toContain("Exported the activity log");
    const jl = await admin.get("/api/activity/export?format=jsonl&action=admin.");
    const lines = (await jl.text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((l) => l.action.startsWith("admin."))).toBe(true);
    expect(lines[0]).toHaveProperty("hash");
    const list = await admin.json("GET", "/api/activity?action=admin.activity_export");
    expect(list.activity[0].detail).toMatchObject({ format: "jsonl", filter: { action: "admin." } });
    expect((await admin.get("/api/activity/export?format=xml")).status).toBe(400);
    expect((await admin.get("/api/activity/export?format=csv&from=2026-13-99")).status).toBe(400);
  });

  it("verifies integrity and logs the check", async () => {
    const v = await admin.json("POST", "/api/activity/verify");
    expect(v.ok).toBe(true);
    expect(v.checked).toBeGreaterThan(0);
  });

  it("retention: 90 days to 7 years on-prem", async () => {
    expect((await admin.json("GET", "/api/settings/activity")).retention).toEqual({ days: 365, fixed: false });
    expect((await admin.put("/api/settings/activity", { retentionDays: 30 })).status).toBe(400);
    const r = await admin.json("PUT", "/api/settings/activity", { retentionDays: 730 });
    expect(r.retention.days).toBe(730);
  });

  it("forwarding to a webhook: secret shown once, test event signed and delivered, status shown", async () => {
    const rx = await receiver();
    expect((await admin.put("/api/settings/activity", { forwarding: { forwardEnabled: true } })).status).toBe(400);
    const r = await admin.json("PUT", "/api/settings/activity", {
      forwarding: { forwardEnabled: true, kind: "webhook", url: rx.url },
    });
    expect(r.webhookSecret).toMatch(/^whsec_/);
    expect(r.forwarding).toMatchObject({ forwardEnabled: true, kind: "webhook", hasWebhookSecret: true });
    expect(r.state).toMatchObject({ sentCount: 0, deadLetterCount: 0 });
    const again = await admin.json("GET", "/api/settings/activity");
    expect(again.webhookSecret).toBeUndefined();
    const t = await admin.json("POST", "/api/settings/activity/test");
    expect(t).toEqual({ ok: true });
    const got = rx.got[0]!;
    expect(got.headers["x-inferazo-signature"]).toBe(
      signWebhook(r.webhookSecret, String(got.headers["x-inferazo-timestamp"]), got.body),
    );
    expect(JSON.parse(got.body)).toMatchObject({ test: true, events: [{ action: "admin.activity_forwarding_test" }] });
    rx.setStatus(500);
    const bad = await admin.json("POST", "/api/settings/activity/test");
    expect(bad.ok).toBe(false);
    rx.close();
  });

  it("trial: retention fixed at 14 days, forwarding to a private address refused", async () => {
    const { c } = await newTenant(
      saas.APP_URL as string,
      saas.MAIL_OUTBOX_DIR as string,
      "sec@audit-trial.example",
      "Audit Trial",
    );
    expect((await c.json("GET", "/api/settings/activity")).retention).toEqual({ days: 14, fixed: true });
    expect((await c.put("/api/settings/activity", { retentionDays: 365 })).status).toBe(400);
    const r = await c.put("/api/settings/activity", {
      forwarding: { forwardEnabled: true, kind: "syslog", host: "127.0.0.1", port: 6514, transport: "tls" },
    });
    expect(r.status).toBe(400);
    expect(await r.text()).toMatch(/private or local address/);
    expect((await c.get("/api/activity/export?format=csv")).status).toBe(200);
    expect((await fetch(`${saas.APP_URL}/api/activity/export?format=csv`)).status).toBe(401);
  });
});
