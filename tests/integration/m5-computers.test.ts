import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { type Client, newTenant, signIn } from "./helpers";

/**
 * M5 agent computers (fake desktops: COMPUTERS_RUNNER=fake) and the Status page, over HTTP: roles, the gateway
 * path a bot uses (scopes, forced approval of confirmed actions, activity log), signed screen links, and tenant
 * isolation in saas (COMPUTERS_IN_SAAS=1 on the test's saas server).
 */
const saas = inject("saas");
const onprem = inject("onprem");

async function mcp(base: string, token: string) {
  const c = new McpClient({ name: "it", version: "1.0.0" });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/api/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return c;
}

describe("saas: agent computers", () => {
  const base = saas.APP_URL as string;
  const outbox = saas.MAIL_OUTBOX_DIR as string;
  let A: Client;
  let B: Client;
  let M: Client;
  let pcA = "";
  let handleA = "";
  let connA = "";

  beforeAll(async () => {
    ({ c: A } = await newTenant(base, outbox, "ann@desk-a.example", "Desk A"));
    ({ c: B } = await newTenant(base, outbox, "bob@desk-b.example", "Desk B"));
    await A.json("POST", "/api/admin/invitations", { email: "mia@desk-a.example", role: "member" }, 201);
    M = await signIn(base, outbox, "mia@desk-a.example");
    const { invitations } = await A.json("GET", "/api/admin/members");
    await M.json("POST", "/api/invitations/accept", {
      id: invitations.find((i: any) => i.email === "mia@desk-a.example").id,
    });
  });

  it("an admin adds and starts a computer; it gets a gateway connector of its own", async () => {
    const r = await A.json("POST", "/api/computers", { name: "desk-1" }, 201);
    pcA = r.id;
    expect((await A.post("/api/computers", { name: "desk-1" })).status).toBe(409);
    expect((await A.post("/api/computers", { name: "../etc" })).status).toBe(400);
    const started = await A.json("POST", `/api/computers/${pcA}/start`);
    expect(started.status).toBe("running");
    expect(started.network).toMatch(/^None/);
    handleA = started.connectorHandle;
    const list = await A.json("GET", "/api/computers");
    expect(list.runsHere).toBe(true);
    expect(list.beta).toMatch(/10 of 10 tasks on our demo office portal/);
    expect(list.beta).toMatch(/ignored an instruction planted/);
    const conns = await A.json("GET", "/api/connectors");
    const c = conns.connectors.find((x: any) => x.kind === "computer");
    expect(c.handle).toBe(handleA);
    connA = c.id;
    // Computers are added on their own page, not as a generic connector.
    expect((await A.post("/api/connectors", { kind: "computer", config: { computerId: pcA } })).status).toBe(400);
  });

  it("members watch (view-only links) but cannot add, start, stop or take over", async () => {
    expect((await M.json("GET", "/api/computers")).computers.map((x: any) => x.id)).toEqual([pcA]);
    const v = await M.json("POST", `/api/computers/${pcA}/view`, { interactive: false });
    expect(v.url).toMatch(/^\/desk\/[\w-]+\.[\w-]+\/vnc\.html\?/);
    expect(v.interactive).toBe(false);
    for (const [m, p, b] of [
      ["POST", "/api/computers", { name: "desk-2" }],
      ["POST", `/api/computers/${pcA}/stop`, undefined],
      ["POST", `/api/computers/${pcA}/view`, { interactive: true }],
      ["DELETE", `/api/computers/${pcA}`, undefined],
    ] as const) {
      expect((await M.req(m, p, b)).status).toBe(403);
    }
    const obs = await M.json("POST", `/api/computers/${pcA}/observe`);
    expect(obs.text).toMatch(/desk-1/);
    expect(obs.image).toBeTruthy();
    expect((await A.json("POST", `/api/computers/${pcA}/view`, { interactive: true })).interactive).toBe(true);
  });

  it("a bot reaches it only when granted, and confirmed actions wait for a person", async () => {
    const bot = await A.json("POST", "/api/gateway/bots", { name: "Admin bot" }, 201);
    const m = await mcp(base, bot.token);
    expect((await m.listTools()).tools).toHaveLength(0);
    await A.json("PUT", `/api/connectors/${connA}/scopes`, {
      principal: `bot:${bot.id}`,
      access: "readwrite",
      tools: ["screenshot", "click", "type", "confirmed_action"],
      approvalTools: [],
      caps: {},
    });
    const names = (await m.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([
      `${handleA}__click`,
      `${handleA}__confirmed_action`,
      `${handleA}__screenshot`,
      `${handleA}__type`,
    ]);
    const ok = await m.callTool({ name: `${handleA}__click`, arguments: { x: 200, y: 300 } });
    expect(ok.isError).toBeFalsy();
    // the fake desk's element 1 is an "OK" submit button: held, and the bot cannot confirm it itself
    const risky = await m.callTool({ name: `${handleA}__click`, arguments: { element: 1, confirmed: true } });
    expect(risky.isError).toBe(true);
    expect((risky.content as any)[0].text).toMatch(/^HELD:/);
    const held = await m.callTool({
      name: `${handleA}__confirmed_action`,
      arguments: { tool: "click", args: { element: 1 }, why: "press OK" },
    });
    expect(held.isError).toBe(true);
    expect(held._meta?.["inferazo/status"]).toBe("approval_required");
    const pending = await A.json("GET", "/api/gateway/approvals");
    expect(pending.approvals.some((a: any) => a.tool === "confirmed_action")).toBe(true);
    await m.close();
    const log = await A.json("GET", "/api/activity");
    const actions = log.activity.map((r: any) => r.action);
    expect(actions).toEqual(expect.arrayContaining(["computer.add", "computer.start", "computer.take_over"]));
  });

  it("tenant B cannot see, start, stop, watch, observe or remove A's computer", async () => {
    expect((await B.json("GET", "/api/computers")).computers).toHaveLength(0);
    for (const [m, p, b] of [
      ["GET", `/api/computers/${pcA}`, undefined],
      ["POST", `/api/computers/${pcA}/start`, undefined],
      ["POST", `/api/computers/${pcA}/stop`, undefined],
      ["POST", `/api/computers/${pcA}/view`, { interactive: false }],
      ["POST", `/api/computers/${pcA}/observe`, undefined],
      ["DELETE", `/api/computers/${pcA}`, undefined],
    ] as const) {
      expect((await B.req(m, p, b)).status).toBe(404);
    }
    // B's own computer with the same name is separate.
    const own = await B.json("POST", "/api/computers", { name: "desk-1" }, 201);
    expect(own.id).not.toBe(pcA);
    expect((await A.json("GET", `/api/computers/${pcA}`)).status).toBe("running");
    expect((await B.json("GET", "/api/status")).connectors.some((c: any) => c.key === `connector:${connA}`)).toBe(
      false,
    );
  });

  it("stop and remove; the gateway connector goes with it", async () => {
    expect((await A.post(`/api/computers/${pcA}/view`, { interactive: false })).status).toBe(200);
    expect((await A.json("POST", `/api/computers/${pcA}/stop`)).status).toBe("stopped");
    expect((await A.post(`/api/computers/${pcA}/view`, { interactive: false })).status).toBe(409);
    await A.json("DELETE", `/api/computers/${pcA}`);
    expect((await A.get(`/api/computers/${pcA}`)).status).toBe(404);
    expect((await A.json("GET", "/api/connectors")).connectors.some((c: any) => c.id === connA)).toBe(false);
  });
  it("Ask → Computers: a task runs as the helper bot, waits for approval inline, is checked, recorded and logged", async () => {
    const list = await A.json("GET", "/api/computer-sessions");
    expect(list.runsHere).toBe(true);
    expect(list.tasks).toHaveLength(10);
    // members watch but cannot start
    expect((await M.req("POST", "/api/computer-sessions", { taskKey: "invoice" })).status).toBe(403);
    const { id } = await A.json("POST", "/api/computer-sessions", { taskKey: "invoice" }, 201);
    // one task at a time on a bot's computer: a second one is refused, or waits in line when asked to
    expect((await A.req("POST", "/api/computer-sessions", { taskKey: "invoice" })).status).toBe(409);
    // Inferazo Cloud takes written tasks too (public websites only, checked by the egress proxy)
    const q = await A.json("POST", "/api/computer-sessions", { task: "Look up the weather", queue: true }, 201);
    expect(q).toMatchObject({ status: "queued", position: 1 });
    expect((await A.json("GET", `/api/computer-sessions/${q.id}`)).position).toBe(1);
    expect((await A.json("POST", `/api/computer-sessions/${q.id}/stop`)).status).toBe("stopped");
    let s: any;
    for (let i = 0; i < 60; i++) {
      s = await A.json("GET", `/api/computer-sessions/${id}`);
      if (s.approval) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(s.status, JSON.stringify({ error: s.error, steps: s.steps })).toBe("waiting_approval");
    expect(s.approval.summary).toMatch(/OK/);
    const v = await M.json("POST", `/api/computer-sessions/${id}/view`, {});
    expect(v.url).toMatch(/view_only|vnc\.html/);
    // only admins approve
    expect((await M.req("POST", `/api/gateway/approvals/${s.approval.id}`, { decision: "approve" })).status).toBe(403);
    await A.json("POST", `/api/gateway/approvals/${s.approval.id}`, { decision: "approve" });
    for (let i = 0; i < 60; i++) {
      s = await A.json("GET", `/api/computer-sessions/${id}`);
      if (!s.active) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(s.status, JSON.stringify({ error: s.error, steps: s.steps })).toBe("done");
    expect(s.answer).toBe("Pressed OK");
    // the fake desktop is not the demo portal, so the invoice check fails honestly
    expect(s.check.pass).toBe(false);
    expect(s.steps.map((x: any) => x.kind)).toEqual(expect.arrayContaining(["action", "approval", "finish"]));
    expect(s.recording).toBe(`/api/computer-sessions/${id}/recording`);
    const rec = await A.req("GET", s.recording);
    expect(rec.status).toBe(200);
    expect(rec.headers.get("content-type")).toBe("video/mp4");
    const log = await A.json("GET", "/api/activity");
    const actions = log.activity.map((r: any) => r.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        "computer.session_start",
        "computer.approval_asked",
        "computer.session_end",
        "computer.replay",
      ]),
    );
    // tenant B sees none of it
    expect((await B.json("GET", "/api/computer-sessions")).sessions).toHaveLength(0);
    expect((await B.req("GET", `/api/computer-sessions/${id}`)).status).toBe(404);
    expect((await B.req("GET", `/api/computer-sessions/${id}/recording`)).status).toBe(404);
    expect((await B.req("POST", `/api/computer-sessions/${id}/stop`)).status).toBe(404);
  });
});

describe("status", () => {
  it("saas: services and per-tenant counts, no host details", async () => {
    const base = saas.APP_URL as string;
    const { c } = await newTenant(base, saas.MAIL_OUTBOX_DIR as string, "sue@status-a.example", "Status A");
    const s = await c.json("GET", "/api/status");
    expect(s.mode).toBe("saas");
    const svc = Object.fromEntries(s.services.map((r: any) => [r.key, r]));
    for (const k of ["web", "parser", "embedder", "qdrant", "model", "gateway"]) expect(svc[k]?.state).toBe("ok");
    expect(svc.qdrant.version).toMatch(/^1\./);
    expect(s.ok).toBe(true);
    expect(s.kpis.answersToday).toBe(0);
    expect(s.connectors).toEqual([]);
    expect(s.host).toBeNull();
    expect(s.hostHidden).toMatch(/app\.inferazo\.com/);
    expect(s.cloudOn).toBe(false);
    expect(s.versions.app).toBe("0.1.0");
  });

  it("onprem: the admin sees the host; a member does not", async () => {
    const base = onprem.APP_URL as string;
    const outbox = onprem.MAIL_OUTBOX_DIR as string;
    // The single tenant's owner (api-onprem.test.ts creates it; created here if this file runs alone).
    const admin = await signIn(base, outbox, "dana@harbor.example").catch(async () => null);
    let a = admin;
    if (!a || (await a.get("/api/me")).status !== 200)
      a = (await newTenant(base, outbox, "dana@harbor.example", "Harbor Legal")).c;
    const s = await a.json("GET", "/api/status");
    expect(s.mode).toBe("onprem");
    expect(s.host.cpus).toBeGreaterThan(0);
    expect(s.host.ramTotalMb).toBeGreaterThan(0);
    expect(s.model.name).toBe("local-qwen");
    expect(s.services.find((r: any) => r.key === "model").state).toBe("ok");
    await a.json("POST", "/api/admin/invitations", { email: "ola@harbor.example", role: "member" }, 201);
    const o = await signIn(base, outbox, "ola@harbor.example");
    const { invitations } = await a.json("GET", "/api/admin/members");
    await o.json("POST", "/api/invitations/accept", {
      id: invitations.find((i: any) => i.email === "ola@harbor.example").id,
    });
    const m = await o.json("GET", "/api/status");
    expect(m.host).toBeNull();
    expect(m.hostHidden).toBe("admins only");
  });

  it("onprem: computers run without any switch", async () => {
    const base = onprem.APP_URL as string;
    const a = await signIn(base, onprem.MAIL_OUTBOX_DIR as string, "dana@harbor.example");
    const r = await a.json("POST", "/api/computers", { name: "office-desk" }, 201);
    expect((await a.json("POST", `/api/computers/${r.id}/start`)).status).toBe("running");
    expect((await a.json("GET", "/api/status")).kpis.computersRunning).toBe(1);
    await a.json("POST", `/api/computers/${r.id}/stop`);
  });
});
