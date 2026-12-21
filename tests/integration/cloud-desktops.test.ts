import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type Client, newTenant, signIn } from "./helpers";

/**
 * Cloud desktops (docs/cloud-desktops.md) end to end: the onprem test server is the customer's install, the saas test
 * server is Inferazo Cloud (both with the fake desk runner). Pair, run a task on a cloud desktop, metering, hours
 * used up, top-up, kill switch, unlink.
 */
const saas = inject("saas");
const onprem = inject("onprem");
const cloudBase = saas.APP_URL as string;

let Cl: Client; // the cloud workspace's owner
let cloudTenant = "";
let Off: Client; // the install's admin
let officeName = "";
let owner: pg.Client;

async function until(c: Client, id: string, ok: (s: any) => boolean, tries = 160) {
  let s: any;
  for (let i = 0; i < tries; i++) {
    s = await c.json("GET", `/api/computer-sessions/${id}`);
    if (ok(s)) return s;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`session never got there: ${JSON.stringify({ status: s?.status, error: s?.error })}`);
}

async function pay(url: string) {
  const r = await fetch(url, { redirect: "manual" });
  expect(r.status).toBe(303);
}

beforeAll(async () => {
  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_saas") });
  await owner.connect();
  ({ c: Cl, tenantId: cloudTenant } = await newTenant(
    cloudBase,
    saas.MAIL_OUTBOX_DIR as string,
    "cy@cloud-desk.example",
    "Cloud Desk Co",
  ));
  // The install's one workspace (the first person on an install owns it; other suites sign in as the same person).
  const base = onprem.APP_URL as string;
  const outbox = onprem.MAIL_OUTBOX_DIR as string;
  const a = await signIn(base, outbox, "dana@harbor.example").catch(() => null);
  Off =
    a && (await a.get("/api/me")).status === 200
      ? a
      : (await newTenant(base, outbox, "dana@harbor.example", "Harbor Legal")).c;
  officeName = (await Off.json("GET", "/api/me")).tenant?.name ?? "Harbor Legal";
});
afterAll(async () => {
  await owner.end();
});

describe("cloud desktops: an install rents desktops on Inferazo Cloud", () => {
  let code = "";

  it("a pair code needs a plan with cloud desktops; the add-on gives one", async () => {
    const no = await Cl.req("POST", "/api/billing/cloud-desks", { action: "code" });
    expect(no.status).toBe(402);
    expect((await no.json()).code).toBe("cloud_desks_plan");
    const { url } = await Cl.json("POST", "/api/billing/checkout", { plan: "desktops", interval: "month" });
    await pay(url);
    await new Promise((r) => setTimeout(r, 5_200)); // entitlements cache
    const b = await Cl.json("GET", "/api/billing");
    expect(b.plan).toBe("desktops");
    expect(b.usage.computer.hoursIncluded).toBe(30);
    code = (await Cl.json("POST", "/api/billing/cloud-desks", { action: "code" }, 201)).code;
    expect(code).toMatch(/^[0-9A-F]{5}-[0-9A-F]{5}$/);
  });

  it("the install links with the code (once); the token is stored sealed, only its hash on the cloud", async () => {
    const before = await Off.json("GET", "/api/computers/cloud");
    expect(before).toMatchObject({ available: true, linked: null });
    expect((await Off.req("POST", "/api/computers/cloud", { code: "AAAAA-BBBBB" })).status).toBe(400);
    const s = await Off.json("POST", "/api/computers/cloud", { code });
    expect(s.linked).toMatchObject({ accountName: "Cloud Desk Co", useCloud: true, keepSignIns: false });
    expect(s.linked.status).toMatchObject({ plan: "desktops", hoursIncluded: 30, running: 0 });
    // a code works once
    expect((await Off.req("POST", "/api/computers/cloud", { code })).status).toBe(400);
    const links = await Cl.json("GET", "/api/billing/cloud-desks");
    expect(links.links).toHaveLength(1);
    expect(links.links[0].name).toBe(officeName);
    const row = await owner.query("select token_hash from cloud_desk_links where tenant_id = $1", [cloudTenant]);
    expect(row.rows[0].token_hash).toMatch(/^[0-9a-f]{64}$/);
    // the cloud API refuses anything without the token
    expect((await fetch(`${cloudBase}/api/cloud-desk/v1/status`)).status).toBe(401);
  });

  it("a task runs on a cloud desktop: started, driven and stopped there, metered on the cloud account", async () => {
    const { id } = await Off.json("POST", "/api/computer-sessions", { taskKey: "invoice" }, 201);
    let s = await until(Off, id, (x) => !!x.approval || !x.active);
    expect(s.status, JSON.stringify({ error: s.error })).toBe("waiting_approval");
    // the live view is the cloud's own link
    const v = await Off.json("POST", `/api/computer-sessions/${id}/view`, {});
    expect(v.url).toContain(cloudBase);
    await Off.json("POST", `/api/gateway/approvals/${s.approval.id}`, { decision: "approve" });
    s = await until(Off, id, (x) => !x.active);
    expect(s.status, JSON.stringify({ error: s.error })).toBe("done");
    const runs = await owner.query(
      "select home_key, container_id, ended_at, sends from cloud_desk_runs where tenant_id = $1 order by started_at",
      [cloudTenant],
    );
    expect(runs.rows.length).toBeGreaterThan(0);
    expect(runs.rows[0].home_key).toMatch(/^iz-desk-home-[0-9a-f]{32}$/);
    // the approved step counted as a send on the cloud side
    expect(runs.rows.reduce((n: number, r: any) => n + r.sends, 0)).toBe(1);
    const acts = (await Cl.json("GET", "/api/activity")).activity.map((r: any) => r.action);
    // The desktop stays up (Online, idle) after the task, like a local one; it goes to sleep after the idle time.
    expect(acts).toEqual(expect.arrayContaining(["cloud_desk.link", "cloud_desk.start", "cloud_desk.view"]));
  });

  it("hours used up: the install's next task stops with the cloud's message; a top-up unblocks it", async () => {
    // The billing month started 2 days ago and 31 hours of cloud desktops are already used in it.
    await owner.query("update tenant_settings set period_start = now() - interval '2 days' where tenant_id = $1", [
      cloudTenant,
    ]);
    await owner.query(
      `insert into cloud_desk_runs (id, tenant_id, link_id, home_key, started_at, ended_at, end_reason)
       select gen_random_uuid()::text, $1, id, 'iz-desk-home-used', now() - interval '40 hours', now() - interval '9 hours', 'stopped'
       from cloud_desk_links where tenant_id = $1 limit 1`,
      [cloudTenant],
    );
    await new Promise((r) => setTimeout(r, 5_200));
    const st = (await Off.json("GET", "/api/computers/cloud")).linked.status;
    expect(st.exhausted).toBe(true);
    const { id } = await Off.json("POST", "/api/computer-sessions", { taskKey: "invoice" }, 201);
    const s = await until(Off, id, (x) => !x.active);
    expect(s.status).toBe("failed");
    expect(s.error).toMatch(/computer-hours.*used up|used up/i);
    expect(s.error).toContain("/settings/billing");

    const { url } = await Cl.json("POST", "/api/billing/topup", { pack: "hours20" });
    await pay(url);
    const after = (await Off.json("GET", "/api/computers/cloud")).linked.status;
    expect(after.exhausted).toBe(false);
    expect(after.hoursTopups).toBe(20);
  });

  it("the workspace's kill switch stops cloud desktops; switching back allows them again", async () => {
    await Cl.json("POST", "/api/billing/cloud-desks", { action: "stop_all" });
    const st = await Off.json("GET", "/api/computers/cloud");
    expect(st.linked.status).toBeNull();
    expect(st.linked.error).toMatch(/stopped for this account/);
    await Cl.json("POST", "/api/billing/cloud-desks", { action: "resume" });
    expect((await Off.json("GET", "/api/computers/cloud")).linked.status).toBeTruthy();
  });

  it("the cloud API enforces its own floors: no terminal, no private addresses, no bot-check bypass", async () => {
    // A second link made straight in the cloud's database, so the test holds a token.
    const token = `izcd_${"t".repeat(40)}`;
    await owner.query(
      "insert into cloud_desk_links (id, tenant_id, name, token_hash, created_by) values (gen_random_uuid()::text, $1, 'Probe', encode(sha256($2::bytea), 'hex'), 'test')",
      [cloudTenant, token],
    );
    const api = (method: string, p: string, body?: unknown) =>
      fetch(`${cloudBase}/api/cloud-desk/v1${p}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const st = await api("POST", "/desks", {
      computerKey: "iz-desk-home-probe0001",
      homeUrl: "http://10.0.0.5/",
      open: true,
    });
    expect(st.status).toBe(201);
    const { id } = await st.json();
    expect((await api("POST", `/desks/${id}/call`, { tool: "run_command", args: { cmd: "id" } })).status).toBe(403);
    for (const url of [
      "http://10.0.0.5/admin",
      "http://127.0.0.1:5432/",
      "http://169.254.169.254/latest/",
      "http://intranet/",
    ]) {
      const r = await (await api("POST", `/desks/${id}/call`, { tool: "open_url", args: { url } })).json();
      expect(r.isError, url).toBe(true);
      expect(r.text).toMatch(/never open/);
    }
    // a bot check on the screen: actions wait for a person (an interactive view clears it)
    await owner.query("update cloud_desk_runs set bot_check = true where id = $1", [id]);
    const held = await api("POST", `/desks/${id}/call`, { tool: "click", args: { element: 1 } });
    expect(held.status).toBe(409);
    expect((await held.json()).code).toBe("bot_check");
    expect((await api("POST", `/desks/${id}/view`, { interactive: true })).status).toBe(200);
    expect((await api("POST", `/desks/${id}/call`, { tool: "screenshot", args: {} })).status).toBe(200);
    expect((await api("POST", `/desks/${id}/stop`, {})).status).toBe(200);
    // another account's desktop is not reachable with this token
    expect((await api("POST", `/desks/${crypto.randomUUID()}/call`, { tool: "screenshot", args: {} })).status).toBe(
      404,
    );
    expect((await api("DELETE", "/link")).status).toBe(200);
    expect((await api("GET", "/status")).status).toBe(401);
  });

  it("Desktops → This server: tasks run here again; unlink revokes the token on the cloud", async () => {
    const back = await Off.json("PATCH", "/api/computers/cloud", { useCloud: false });
    expect(back.linked.useCloud).toBe(false);
    const n0 = (await owner.query("select count(*)::int as n from cloud_desk_runs where tenant_id = $1", [cloudTenant]))
      .rows[0].n;
    const { id } = await Off.json("POST", "/api/computer-sessions", { taskKey: "invoice" }, 201);
    const s = await until(Off, id, (x) => !["starting", "queued"].includes(x.status));
    expect(s.containerId ?? "").not.toMatch(/^cloud:/);
    await Off.json("POST", `/api/computer-sessions/${id}/stop`);
    const n1 = (await owner.query("select count(*)::int as n from cloud_desk_runs where tenant_id = $1", [cloudTenant]))
      .rows[0].n;
    expect(n1).toBe(n0);

    const gone = await Off.json("DELETE", "/api/computers/cloud");
    expect(gone.linked).toBeNull();
    const l = await owner.query("select revoked_at from cloud_desk_links where tenant_id = $1", [cloudTenant]);
    expect(l.rows[0].revoked_at).not.toBeNull();
    expect((await Cl.json("GET", "/api/billing/cloud-desks")).links).toHaveLength(0);
  });
});
