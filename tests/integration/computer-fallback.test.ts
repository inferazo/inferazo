import { internalComputerToken } from "@inferazo/bots/computer-tool";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { type Client, newTenant, signIn } from "./helpers";

/**
 * The computer tool, the web app's side: when a bot calls <computer>.use the worker asks
 * /api/internal/computer-fallback to start a computer session (and the web app reports progress and the result in
 * the chat). It is refused without the worker's token, for a bot that may not use the computer, for a start address
 * the workspace's computers may not open (off its allow-list when it has one; private, internal or our own
 * addresses always on Inferazo Cloud); otherwise it is an ordinary computer session (saved logins, approvals).
 */
const saas = inject("saas");
const onprem = inject("onprem");
const TOKEN = `Bearer ${internalComputerToken("test-secret-test-secret-test-secret")}`;

async function call(base: string, body: Record<string, unknown>, auth: string | null = TOKEN) {
  return fetch(`${base}/api/internal/computer-fallback`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) },
    body: JSON.stringify(body),
  });
}

async function idle(c: Client) {
  for (let i = 0; i < 120; i++) {
    const { sessions } = await c.json("GET", "/api/computer-sessions");
    const open = (sessions as any[]).filter((s) => !s.finishedAt);
    let busy = 0;
    for (const s of open) {
      if (!(await c.json("GET", `/api/computer-sessions/${s.id}`)).active) continue;
      busy++;
      await c.req("POST", `/api/computer-sessions/${s.id}/stop`);
    }
    if (!busy) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("the computer stayed busy");
}

/** A bot that was given the computer (starting a demo task with it does that), and the computer's handle. */
async function botWithComputer(c: Client, name: string) {
  await idle(c);
  const bot = await c.json("POST", "/api/bots", { name, instructions: "Office helper." }, 201);
  const botId = bot.id ?? bot.bot?.id;
  await c.json("POST", "/api/computer-sessions", { taskKey: "invoice", botId }, 201);
  await idle(c);
  // every bot has its own computer (made with its first task): that computer's connector
  const { computers } = await c.json("GET", "/api/computers");
  const handle = computers.find((x: any) => x.botId === botId).connectorHandle as string;
  return { botId, handle };
}

describe("onprem: a bot uses its computer when there is no connector", () => {
  const base = onprem.APP_URL as string;
  const outbox = onprem.MAIL_OUTBOX_DIR as string;
  let A: Client;
  let me: any;

  beforeAll(async () => {
    const a = await signIn(base, outbox, "dana@harbor.example").catch(() => null);
    A =
      a && (await a.get("/api/me")).status === 200
        ? a
        : (await newTenant(base, outbox, "dana@harbor.example", "Harbor Legal")).c;
    me = await A.json("GET", "/api/me");
  });

  it("only the worker may call it, and only for a bot that may use the computer, on an allowed site", async () => {
    const { botId, handle } = await botWithComputer(A, `Mail helper ${Date.now() % 100000}`);
    const ask = {
      tenantId: me.tenant.id,
      botId,
      computer: handle,
      actor: `user:${me.user.id}`,
      service: "Outlook",
      task: "Find the newest email from Baraka Logistics and tell me its subject",
      reason: "no_connector",
    };
    expect((await call(base, { ...ask, site: "http://demo.inferazo.test/" }, null)).status).toBe(401);
    expect((await call(base, { ...ask, site: "http://demo.inferazo.test/" }, "Bearer nope")).status).toBe(401);

    const other = await A.json(
      "POST",
      "/api/bots",
      { name: `No computer ${Date.now() % 100000}`, instructions: "x" },
      201,
    );
    const r1 = await call(base, { ...ask, botId: other.id ?? other.bot?.id, site: "http://demo.inferazo.test/" });
    expect(r1.status).toBe(403);
    expect((await r1.json()).code).toBe("computer_not_enabled");

    // With an allow-list, a start address off it is refused (an empty list on-prem means any site).
    const before = await A.json("GET", "/api/computers/settings");
    await A.json("PUT", "/api/computers/allow", { allow: ["example.com"] });
    const r2 = await call(base, { ...ask, site: "https://outlook.office.com/mail/" });
    expect(r2.status).toBe(403);
    expect((await r2.json()).code).toBe("site_not_allowed");
    await A.json("PUT", "/api/computers/allow", { allow: before.settings?.allow ?? before.allow ?? [] });
    // the cloud metadata address is never a site the computer may open, whatever the settings
    const r4 = await call(base, { ...ask, site: "http://169.254.169.254/latest/" });
    expect(r4.status).toBe(403);
    expect((await r4.json()).code).toBe("site_not_allowed");

    const r3 = await call(base, { ...ask, site: "http://demo.inferazo.test/" });
    expect(r3.status).toBe(201);
    const { sessionId } = await r3.json();
    const s = await A.json("GET", `/api/computer-sessions/${sessionId}`);
    expect(s.task).toMatch(/Start at http:\/\/demo\.inferazo\.test\/\. There is no Outlook connector/);
    const st = await fetch(`${base}/api/internal/computer-fallback/${sessionId}?tenantId=${me.tenant.id}`, {
      headers: { authorization: TOKEN },
    });
    expect(st.status).toBe(200);
    expect(typeof (await st.json()).status).toBe("string");
    const { activity } = await A.json("GET", "/api/activity?limit=30");
    expect(
      activity.some(
        (x: any) => x.action === "computer.fallback" && x.targetId === sessionId && x.detail?.service === "Outlook",
      ),
    ).toBe(true);
    await idle(A);
  });
});

describe("onprem: Grok Bot's chat flow", () => {
  const base = onprem.APP_URL as string;
  const outbox = onprem.MAIL_OUTBOX_DIR as string;

  it("one live status line replaced in place, gone when it ends; the download kept in the bot's Library; link chips", async () => {
    const a = await signIn(base, outbox, "dana@harbor.example").catch(() => null);
    const A =
      a && (await a.get("/api/me")).status === 200
        ? a
        : (await newTenant(base, outbox, "dana@harbor.example", "Harbor Legal")).c;
    const me = await A.json("GET", "/api/me");
    const { botId, handle } = await botWithComputer(A, `Chat flow ${Date.now() % 100000}`);
    const r = await call(base, {
      tenantId: me.tenant.id,
      botId,
      computer: handle,
      actor: `user:${me.user.id}`,
      task: "CHATFLOW-TEST: get the report",
      site: "http://demo.inferazo.test/",
    });
    expect(r.status).toBe(201);
    const { sessionId } = await r.json();
    const { room } = await A.json("GET", `/api/bots/${botId}/dm`);
    const statusOf = async () =>
      ((await A.json("GET", `/api/bots/rooms/${room.slug}/messages`)).messages as any[]).filter((m) =>
        (m.attachments ?? []).some((x: any) => x.sessionId === sessionId && x.kind === "status"),
      );
    const seen = new Set<string>();
    const msgs = async () => (await A.json("GET", `/api/bots/rooms/${room.slug}/messages`)).messages as any[];
    let s: any = null;
    let signedIn = false;
    for (let i = 0; i < 120; i++) {
      for (const m of await statusOf()) if (m.body) seen.add(m.body);
      s = await A.json("GET", `/api/computer-sessions/${sessionId}`);
      if (!s.active) break;
      // The demo portal starts on its sign-in page and there is no saved login: Grok Bot's login wall
      if (s.status === "waiting_person" && !signedIn) {
        const card = (await msgs()).find((m) =>
          (m.attachments ?? []).some((x: any) => x.sessionId === sessionId && x.kind === "signin"),
        );
        if (card) {
          expect(card.attachments[0].site).toBe("demo.inferazo.test");
          expect(card.body).toMatch(
            /^Inferazo needs a sign-in before I can CHATFLOW-TEST: get the report\. Passwords are stored encrypted, filled into the page only when needed, and never visible to me\.$/,
          );
          const r2 = await A.json("POST", `/api/computer-sessions/${sessionId}/sign-in`, {
            site: "demo.inferazo.test",
            username: "dana",
            password: "Chatflow-Pass-5521",
            save: false,
          });
          expect(r2).toMatchObject({ state: "signed_in", saved: false });
          signedIn = true;
        }
      }
      await new Promise((res) => setTimeout(res, 250));
    }
    expect(signedIn).toBe(true);
    // the password is in no chat message
    expect(JSON.stringify(await msgs())).not.toContain("Chatflow-Pass-5521");
    expect(s.active).toBe(false);
    // ONE status message for the session, edited in place: several phrases over time, then hidden
    let lines: any[] = [];
    for (let i = 0; i < 60; i++) {
      lines = await statusOf();
      if (lines[0]?.attachments?.[0]?.done) break;
      await new Promise((res) => setTimeout(res, 250));
    }
    expect(lines).toHaveLength(1);
    expect(lines[0].attachments[0]).toMatchObject({ kind: "status", done: true });
    expect(lines[0].body).toBe("");
    expect(
      [...seen].some((p) =>
        /^(Opening|Reading|Working on) Inferazo|^Connecting to my computer|^Starting the browser/.test(p),
      ),
    ).toBe(true);
    // the download went to the Library on its own and is listed in the bot's Library tab
    let saved: any = null;
    for (let i = 0; i < 40 && !saved; i++) {
      s = await A.json("GET", `/api/computer-sessions/${sessionId}`);
      saved = s.downloads.find((d: any) => d.name === "report.pdf" && d.savedId);
      if (!saved) await new Promise((res) => setTimeout(res, 250));
    }
    expect(saved).toBeTruthy();
    const { items } = await A.json("GET", `/api/bots/${botId}/library`);
    expect(items.find((x: any) => x.id === `dl-${saved.savedId}`)).toMatchObject({
      kind: "file",
      type: "download",
      name: "report.pdf",
      url: `/api/library/files/${saved.savedId}`,
    });
    // link chips: the visited page, without its query string
    expect(s.pages.map((p: any) => p.url)).toContain("http://demo.inferazo.test/files/report.pdf");
    await idle(A);
  }, 120_000);

  it('"yes" typed in the chat answers its one open approval card (no bot run); the card names the website', async () => {
    const a = await signIn(base, outbox, "dana@harbor.example").catch(() => null);
    const A =
      a && (await a.get("/api/me")).status === 200
        ? a
        : (await newTenant(base, outbox, "dana@harbor.example", "Harbor Legal")).c;
    const me = await A.json("GET", "/api/me");
    const { botId, handle } = await botWithComputer(A, `Chat yes ${Date.now() % 100000}`);
    const r = await call(base, {
      tenantId: me.tenant.id,
      botId,
      computer: handle,
      actor: `user:${me.user.id}`,
      task: "CHATFLOW-YES: press OK",
      site: "http://demo.inferazo.test/start",
    });
    expect(r.status).toBe(201);
    const { sessionId } = await r.json();
    const { room } = await A.json("GET", `/api/bots/${botId}/dm`);
    let card: any = null;
    for (let i = 0; i < 120 && !card; i++) {
      const msgs = (await A.json("GET", `/api/bots/rooms/${room.slug}/messages`)).messages as any[];
      card = msgs.find((m) =>
        (m.attachments ?? []).some((x: any) => x.sessionId === sessionId && x.kind === "approval"),
      );
      if (!card) await new Promise((res) => setTimeout(res, 250));
    }
    expect(card.body).toBe('Before I go on I need your OK: Click button "OK" on demo.inferazo.test.');
    // the card the chat embeds is in words: no stored JSON anywhere a person reads it
    const ap = (await A.json("GET", `/api/gateway/approvals/${card.attachments[0].approvalId}`)).approval;
    expect(ap.step).toMatch(/^Click button "OK"/);
    const chatText = JSON.stringify((await A.json("GET", `/api/bots/rooms/${room.slug}/messages`)).messages);
    expect(`${chatText} ${ap.step} ${ap.reason ?? ""}`).not.toContain('{"tool"');
    expect(`${chatText}`).not.toContain('{\\"tool\\"');
    const said = await A.json("POST", `/api/bots/rooms/${room.slug}/messages`, { body: "Yes" }, 201);
    expect(said.runs).toEqual([]);
    expect(said.answered).toMatchObject({ id: card.attachments[0].approvalId });
    let s: any = null;
    for (let i = 0; i < 120; i++) {
      s = await A.json("GET", `/api/computer-sessions/${sessionId}`);
      if (!s.active) break;
      await new Promise((res) => setTimeout(res, 250));
    }
    expect(s.status).toBe("done");
    expect(s.answer).toBe("Pressed OK");
    await idle(A);
  }, 120_000);

  it("a yes already written in the chat is the OK for the matching held step: no card, and the log says so", async () => {
    const a = await signIn(base, outbox, "dana@harbor.example").catch(() => null);
    const A =
      a && (await a.get("/api/me")).status === 200
        ? a
        : (await newTenant(base, outbox, "dana@harbor.example", "Harbor Legal")).c;
    const me = await A.json("GET", "/api/me");
    const { botId, handle } = await botWithComputer(A, `Chat go-ahead ${Date.now() % 100000}`);
    const { room } = await A.json("GET", `/api/bots/${botId}/dm`);
    await A.json("POST", `/api/bots/rooms/${room.slug}/messages`, { body: "Yes, press OK" }, 201);
    const r = await call(base, {
      tenantId: me.tenant.id,
      botId,
      computer: handle,
      actor: `user:${me.user.id}`,
      task: "CHATFLOW-YES: press OK",
      site: "http://demo.inferazo.test/start",
    });
    expect(r.status).toBe(201);
    const { sessionId } = await r.json();
    let s: any = null;
    for (let i = 0; i < 160; i++) {
      s = await A.json("GET", `/api/computer-sessions/${sessionId}`);
      if (!s.active) break;
      await new Promise((res) => setTimeout(res, 250));
    }
    expect(s.status).toBe("done");
    expect(s.answer).toBe("Pressed OK");
    const msgs = (await A.json("GET", `/api/bots/rooms/${room.slug}/messages`)).messages as any[];
    expect(
      msgs.some((m) => (m.attachments ?? []).some((x: any) => x.sessionId === sessionId && x.kind === "approval")),
    ).toBe(false);
    const log = await A.json("GET", "/api/activity?limit=50");
    const rows = log.activity as any[];
    expect(rows.some((x) => x.action === "computer.approval_from_chat")).toBe(true);
    await idle(A);
  }, 120_000);
});

describe("onprem: account check before signing up (Grok Bot's)", () => {
  const base = onprem.APP_URL as string;
  const outbox = onprem.MAIL_OUTBOX_DIR as string;

  it("a sign-up form asks in the chat; Create saves a new password to the Vault and fills it; next time: Sign in instead", async () => {
    const a = await signIn(base, outbox, "dana@harbor.example").catch(() => null);
    const A =
      a && (await a.get("/api/me")).status === 200
        ? a
        : (await newTenant(base, outbox, "dana@harbor.example", "Harbor Legal")).c;
    const me = await A.json("GET", "/api/me");
    const { botId, handle } = await botWithComputer(A, `Sign up ${Date.now() % 100000}`);
    const { room } = await A.json("GET", `/api/bots/${botId}/dm`);
    const msgs = async () => (await A.json("GET", `/api/bots/rooms/${room.slug}/messages`)).messages as any[];
    const start = async () => {
      const r = await call(base, {
        tenantId: me.tenant.id,
        botId,
        computer: handle,
        actor: `user:${me.user.id}`,
        task: "CHATFLOW-SIGNUP: order the mug",
        site: "http://demo.inferazo.test/signup",
      });
      expect(r.status).toBe(201);
      return (await r.json()).sessionId as string;
    };
    const cardFor = async (sessionId: string) => {
      for (let i = 0; i < 120; i++) {
        const m = (await msgs()).find((x) =>
          (x.attachments ?? []).some((y: any) => y.sessionId === sessionId && y.kind === "signup"),
        );
        if (m) return m;
        await new Promise((res) => setTimeout(res, 250));
      }
      throw new Error("no sign-up card");
    };
    const finished = async (sessionId: string) => {
      let s: any = null;
      for (let i = 0; i < 120; i++) {
        s = await A.json("GET", `/api/computer-sessions/${sessionId}`);
        if (!s.active) return s;
        await new Promise((res) => setTimeout(res, 250));
      }
      return s;
    };

    // 1. no account yet: "Create an account on <site>? Uses <email>"
    const first = await start();
    const card = await cardFor(first);
    expect(card.attachments[0].site).toBe("demo.inferazo.test");
    expect(card.body).toMatch(
      /^Inferazo needs an account before I can CHATFLOW-SIGNUP: order the mug\. I never create/,
    );
    const info = await A.json("GET", `/api/computer-sessions/${first}/sign-up`);
    expect(info).toMatchObject({
      available: true,
      site: "demo.inferazo.test",
      email: "dana@harbor.example",
      existing: null,
      waiting: true,
      canCreate: true,
      saveTo: "bot",
    });
    // Sign in instead needs an account to sign in with
    expect((await A.req("POST", `/api/computer-sessions/${first}/sign-up`, { decision: "signin" })).status).toBe(400);
    const made = await A.json("POST", `/api/computer-sessions/${first}/sign-up`, { decision: "create" });
    expect(made).toEqual({ site: "demo.inferazo.test", decision: "created", state: "created", saved: "bot" });
    // answered once
    expect((await A.req("POST", `/api/computer-sessions/${first}/sign-up`, { decision: "create" })).status).toBe(409);
    const s1 = await finished(first);
    expect(s1.status, JSON.stringify(s1.steps?.map((x: any) => x.summary))).toBe("done");
    expect(s1.answer).toBe("Account made and ready.");
    // the password went to the bot's Vault, and nowhere a person or the model reads
    const { logins } = await A.json("GET", "/api/computers/logins");
    expect((logins as any[]).some((l) => l.site === "demo.inferazo.test" && l.botId === botId)).toBe(true);
    const { activity } = await A.json("GET", "/api/activity?limit=500");
    const created = (activity as any[]).find((x) => x.action === "computer.account_created" && x.targetId === first);
    expect(created.detail).toMatchObject({ site: "demo.inferazo.test", bot: botId, outcome: "created" });
    // no password anywhere a person or the model reads: the session, its steps, the chat, the activity log
    expect(JSON.stringify([s1, await msgs(), made, activity])).not.toMatch(/password"\s*:\s*"/);

    // 2. the next time the bot reaches the form, it has an account there: Sign in instead
    const second = await start();
    const card2 = await cardFor(second);
    expect(card2.body).toMatch(/already have an account there/);
    expect(await A.json("GET", `/api/computer-sessions/${second}/sign-up`)).toMatchObject({ existing: "vault" });
    expect(await A.json("POST", `/api/computer-sessions/${second}/sign-up`, { decision: "signin" })).toEqual({
      site: "demo.inferazo.test",
      decision: "signin",
    });
    const s2 = await finished(second);
    expect(s2.answer).toBe("Used the existing account.");

    // 3. Not now ends the task there
    const third = await start();
    await cardFor(third);
    await A.json("POST", `/api/computer-sessions/${third}/sign-up`, { decision: "skip" });
    const s3 = await finished(third);
    expect(s3.status).toBe("stopped");
    expect(s3.answer ?? s3.error ?? "").toMatch(/chose not to create an account/);
    await idle(A);
    // three tasks woke this bot's computer: put it to sleep so later suites get a desktop slot at once
    const machine = (await A.json("GET", `/api/bots/${botId}/computer`)).computer;
    if (machine?.id) await A.req("POST", `/api/computers/${machine.id}/stop`);
  }, 180_000);
});

describe("saas: the trial's computer opens public websites, never private ones", () => {
  it("takes a public service and refuses an internal address on Inferazo Cloud", async () => {
    const base = saas.APP_URL as string;
    const { c } = await newTenant(
      base,
      saas.MAIL_OUTBOX_DIR as string,
      `fb${Date.now() % 100000}@trial.example`,
      "Trial Co",
    );
    const me = await c.json("GET", "/api/me");
    const { botId, handle } = await botWithComputer(c, "Trial helper");
    const ask = {
      tenantId: me.tenant.id,
      botId,
      computer: handle,
      actor: `user:${me.user.id}`,
      service: "Outlook",
      task: "Read my newest email",
    };
    for (const site of ["http://10.0.0.5/", "http://169.254.169.254/", "http://intranet/", "http://localhost:3000/"]) {
      const r = await call(base, { ...ask, site });
      expect(r.status, site).toBe(403);
      expect((await r.json()).code, site).toBe("site_not_allowed");
    }
    const ok = await call(base, { ...ask, site: "https://outlook.office.com/" });
    expect(ok.status).toBe(201);
    const { sessionId } = await ok.json();
    const st = await fetch(`${base}/api/internal/computer-fallback/${sessionId}?tenantId=${me.tenant.id}`, {
      headers: { authorization: TOKEN },
    });
    expect(["queued", "starting", "running", "done", "failed"]).toContain((await st.json()).status);
    await idle(c);
  });
});
