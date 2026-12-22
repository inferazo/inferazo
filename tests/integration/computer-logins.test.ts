import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { type Client, fakeRequests, inviteLink, newTenant, signIn } from "./helpers";

/**
 * Saved logins for agent computers (fake desktops, whose demo portal shows the staff sign-in first on an install):
 * Inferazo Cloud refuses all of it; on-prem a person signs in by Take over and keeps the bot signed in, the next
 * session starts signed in, a saved password signs in after the session is removed (and never reaches the model,
 * the step log, the activity log or the gateway's call log), a 2-step page asks a person, and another bot cannot use
 * the first bot's password.
 */
const saas = inject("saas");
const onprem = inject("onprem");
const fake = inject("fakeLlm") as string;
const PASSWORD = "Vault-Test-Pass-9137";
const DEMO = "demo.inferazo.test";

async function until(c: Client, id: string, ok: (s: any) => boolean, tries = 120) {
  let s: any;
  for (let i = 0; i < tries; i++) {
    s = await c.json("GET", `/api/computer-sessions/${id}`);
    if (ok(s)) return s;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`session never got there: ${JSON.stringify({ status: s?.status, steps: s?.steps?.length })}`);
}

describe("saas: no saved logins on Inferazo Cloud", () => {
  it("refuses saving, listing and keeping sign-ins, and explains why", async () => {
    const base = saas.APP_URL as string;
    const { c } = await newTenant(base, saas.MAIL_OUTBOX_DIR as string, "lia@logins-saas.example", "Logins SaaS");
    for (const [m, p, b] of [
      ["GET", "/api/computers/logins", undefined],
      ["POST", "/api/computers/logins", { botId: "x", site: DEMO, password: "p" }],
      ["POST", "/api/computer-sessions/x/sign-in", { site: DEMO, password: "p" }],
    ] as const) {
      const r = await c.req(m, p, b);
      expect(r.status, `${m} ${p}`).toBe(403);
      expect((await r.json()).error).toMatch(/Pro and Team plans and with your own server|paid plans and your own server/);
    }
    // Removing is always allowed (a workspace that left a paid plan can still clear what it saved): 404 here.
    expect((await c.req("DELETE", "/api/computers/logins/x")).status).toBe(404);
    const list = await c.json("GET", "/api/computer-sessions");
    expect(list.logins.available).toBe(false);
    expect(list.tasks.some((t: any) => t.key === "staff_leave")).toBe(false);
    expect((await c.req("POST", "/api/computer-sessions", { taskKey: "staff_leave" })).status).toBe(400);
  });
});

describe("onprem: saved sessions and the password vault", () => {
  const base = onprem.APP_URL as string;
  const outbox = onprem.MAIL_OUTBOX_DIR as string;
  let A: Client;
  let helperId = "";

  beforeAll(async () => {
    const a = await signIn(base, outbox, "dana@harbor.example").catch(() => null);
    A =
      a && (await a.get("/api/me")).status === 200
        ? a
        : (await newTenant(base, outbox, "dana@harbor.example", "Harbor Legal")).c;
  });

  it("a person signs in by Take over and keeps the bot signed in; the next session starts signed in", async () => {
    const list = await A.json("GET", "/api/computer-sessions");
    expect(list.logins.available).toBe(true);
    expect(list.tasks.some((t: any) => t.key === "staff_leave")).toBe(true);
    const { id } = await A.json("POST", "/api/computer-sessions", { taskKey: "staff_leave" }, 201);
    // no saved login: the bot stops and asks a person
    let s = await until(A, id, (x) => x.status === "waiting_person");
    expect(s.needs).toMatch(/demo\.inferazo\.test needs signing in/);
    expect((await A.json("POST", `/api/computer-sessions/${id}/take-over`)).status).toBe("paused");
    // the site must be allowed
    expect(
      (await A.req("POST", `/api/computer-sessions/${id}/give-back`, { keepSignedIn: "evil.example" })).status,
    ).toBe(400);
    const back = await A.json("POST", `/api/computer-sessions/${id}/give-back`, { keepSignedIn: DEMO });
    expect(back.saved.site).toBe(DEMO);
    s = await until(A, id, (x) => !x.active);
    expect(s.status, JSON.stringify(s.steps.map((x: any) => x.summary))).toBe("done");
    expect(s.answer).toMatch(/17 days/); // (a fake desktop has no egress events, so the demo check itself fails)
    const rows = (await A.json("GET", "/api/computers/logins")).logins;
    const saved = rows.find((r: any) => r.site === DEMO && r.kind === "session");
    expect(saved.savedBy).toBe("dana@harbor.example");
    expect(saved.expiresAt).toBeTruthy();
    helperId = saved.botId;

    // next session: restored before the task, no person needed
    const { id: id2 } = await A.json("POST", "/api/computer-sessions", { taskKey: "staff_leave" }, 201);
    const s2 = await until(A, id2, (x) => !x.active);
    expect(s2.status).toBe("done");
    expect(s2.steps.some((x: any) => /Needs you/.test(x.summary))).toBe(false);
    const acts = (await A.json("GET", "/api/activity")).activity.map((r: any) => r.action);
    expect(acts).toEqual(
      expect.arrayContaining(["computer.needs_person", "computer.login_saved", "computer.login_restored"]),
    );
  });

  it("after the session is removed, the saved password signs in; it never shows anywhere", async () => {
    const rows = (await A.json("GET", "/api/computers/logins")).logins;
    for (const r of rows) await A.json("DELETE", `/api/computers/logins/${r.id}`);
    expect(
      (await A.req("POST", "/api/computers/logins", { botId: helperId, site: "elsewhere.example", password: "x" }))
        .status,
    ).toBe(400);
    await A.json("POST", "/api/computers/logins", {
      botId: helperId,
      site: DEMO,
      username: "mary.wanjiru",
      password: PASSWORD,
      autoSubmit: true,
    });
    const listed = await A.req("GET", "/api/computers/logins");
    const listedText = await listed.text();
    expect(listedText).not.toContain(PASSWORD);
    expect(listedText).not.toContain("mary.wanjiru");
    const { id } = await A.json("POST", "/api/computer-sessions", { taskKey: "staff_leave" }, 201);
    const s = await until(A, id, (x) => !x.active);
    expect(s.status, JSON.stringify(s.steps.map((x: any) => x.summary))).toBe("done");
    expect(s.answer).toMatch(/17 days/);
    expect(s.steps.some((x: any) => x.tool === "sign_in")).toBe(true);
    const activity = await A.req("GET", "/api/activity?limit=500");
    const everywhere = [JSON.stringify(s), await activity.text(), JSON.stringify(await fakeRequests(fake))].join("\n");
    expect(everywhere).not.toContain(PASSWORD);
    expect(everywhere).toContain("computer.sign_in");
  });

  it("a 2-step code page stops the bot and asks a person", async () => {
    await A.json("POST", "/api/computers/logins", {
      botId: helperId,
      site: DEMO,
      username: "peter.otieno",
      password: PASSWORD,
      autoSubmit: true,
    });
    const { id } = await A.json("POST", "/api/computer-sessions", { taskKey: "staff_leave" }, 201);
    const s = await until(A, id, (x) => x.status === "waiting_person" && !!x.form);
    expect(s.needs).toMatch(/2-step verification code/);
    await A.json("POST", `/api/computer-sessions/${id}/stop`);
    expect((await until(A, id, (x) => !x.active)).status).toBe("stopped");
  });

  it("a 2-step code can be typed in a secure form instead of taking over; the code is kept nowhere", async () => {
    const CODE = "730194";
    const { id } = await A.json("POST", "/api/computer-sessions", { taskKey: "staff_leave" }, 201);
    const s = await until(A, id, (x) => x.status === "waiting_person" && !!x.form);
    expect(s.form).toMatchObject({
      source: "computer",
      status: "pending",
      canFill: true,
      fields: [{ key: "code", kind: "code" }],
    });
    // It is on Approvals (phone) too.
    expect((await A.json("GET", "/api/forms")).forms.map((f: any) => f.id)).toContain(s.form.id);
    expect((await A.req("POST", `/api/forms/${s.form.id}`, { action: "fill", values: { code: "" } })).status).toBe(400);
    expect(await A.json("POST", `/api/forms/${s.form.id}`, { action: "fill", values: { code: CODE } })).toMatchObject({
      status: "used",
      state: "signed_in",
    });
    expect((await A.req("POST", `/api/forms/${s.form.id}`, { action: "fill", values: { code: CODE } })).status).toBe(
      409,
    );
    const done = await until(A, id, (x) => !x.active);
    expect(done.status, JSON.stringify(done.steps.map((x: any) => x.summary))).toBe("done");
    expect(done.answer).toMatch(/17 days/);
    const activity = await A.req("GET", "/api/activity?limit=500");
    const activityText = await activity.text();
    const everywhere = [JSON.stringify(done), activityText, JSON.stringify(await fakeRequests(fake))].join("\n");
    expect(everywhere).not.toContain(CODE);
    expect(activityText).toContain("form filled: 1 field");
  });

  it("the chat's Sign in form types a login into the running computer and saves it to the vault; no model sees it", async () => {
    const SIGNIN_PW = "Chat-Signin-Pass-5512";
    for (const r of (await A.json("GET", "/api/computers/logins")).logins)
      await A.json("DELETE", `/api/computers/logins/${r.id}`);
    const { id } = await A.json("POST", "/api/computer-sessions", { taskKey: "staff_leave" }, 201);
    await until(A, id, (x) => x.status === "waiting_person");
    expect(
      (await A.req("POST", `/api/computer-sessions/${id}/sign-in`, { site: "elsewhere.example", password: "x" }))
        .status,
    ).toBe(400);
    expect((await A.req("POST", `/api/computer-sessions/${id}/sign-in`, { site: DEMO, password: "" })).status).toBe(
      400,
    );
    const r = await A.json("POST", `/api/computer-sessions/${id}/sign-in`, {
      site: DEMO,
      username: "mary.wanjiru",
      password: SIGNIN_PW,
      save: true,
    });
    expect(r).toEqual({ site: DEMO, state: "signed_in", saved: true });
    const done = await until(A, id, (x) => !x.active);
    expect(done.status, JSON.stringify(done.steps.map((x: any) => x.summary))).toBe("done");
    expect(done.answer).toMatch(/17 days/);
    // saved as a vault Login for the bot
    const vault = await A.json("GET", "/api/vault");
    expect(vault.items.find((i: any) => i.kind === "login" && i.site === DEMO)?.bots.map((b: any) => b.id)).toEqual([
      helperId,
    ]);
    const activity = await A.req("GET", "/api/activity?limit=500");
    const everywhere = [
      JSON.stringify(done),
      await activity.text(),
      JSON.stringify(vault),
      JSON.stringify(await fakeRequests(fake)),
    ].join("\n");
    expect(everywhere).not.toContain(SIGNIN_PW);
    // a stopped session cannot be signed in to
    expect(
      (await A.req("POST", `/api/computer-sessions/${id}/sign-in`, { site: DEMO, password: SIGNIN_PW })).status,
    ).toBe(409);
  });

  it("a member who did not start the task can neither see nor decide its computer approvals", async () => {
    await A.json("POST", "/api/admin/invitations", { email: "otto@harbor.example", role: "member" }, 201).catch(
      () => null,
    );
    const M = await signIn(base, outbox, "otto@harbor.example");
    await M.req("POST", "/api/invitations/accept", { id: inviteLink(outbox, "otto@harbor.example") });
    expect((await M.json("GET", "/api/gateway/approvals")).approvals).toEqual([]);
    expect((await M.req("POST", "/api/gateway/approvals/nope", { decision: "approve" })).status).toBe(404);
    const pending = (await A.json("GET", "/api/gateway/approvals")).approvals as { id: string }[];
    if (pending[0])
      expect((await M.req("POST", `/api/gateway/approvals/${pending[0].id}`, { decision: "reject" })).status).toBe(403);
  });

  it("another bot cannot use the helper bot's saved password", async () => {
    const bot = await A.json("POST", "/api/gateway/bots", { name: "Other bot" }, 201);
    const conns = await A.json("GET", "/api/connectors");
    const c = conns.connectors.find((x: any) => x.kind === "computer");
    // start only that computer: other suites leave more computers in this workspace than the server may run at once
    const pcs = ((await A.json("GET", "/api/computers")).computers as any[]).filter(
      (x) => x.connectorHandle === c.handle,
    );
    for (const pc of pcs) await A.json("POST", `/api/computers/${pc.id}/start`);
    await A.json("PUT", `/api/connectors/${c.id}/scopes`, {
      principal: `bot:${bot.id}`,
      access: "readwrite",
      tools: ["sign_in"],
      approvalTools: [],
      caps: {},
    });
    const m = new McpClient({ name: "it", version: "1.0.0" });
    await m.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/api/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${bot.token}` } },
      }),
    );
    const r = await m.callTool({ name: `${c.handle}__sign_in`, arguments: { site: DEMO } });
    expect((r.content as any)[0].text).toMatch(/no saved password/);
    await m.close();
    for (const pc of pcs) await A.json("POST", `/api/computers/${pc.id}/stop`);
  });
});
