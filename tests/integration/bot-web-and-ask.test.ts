import type http from "node:http";
import {
  BotBroker,
  BotWorker,
  createRun,
  followHandoff,
  InProcessSandbox,
  internalWebToken,
  RoutinesGateway,
  StubGateway,
  webBotWebDeps,
} from "@inferazo/bots";
import { ComputerToolGateway } from "@inferazo/bots/computer-tool";
import { loadConfig } from "@inferazo/core";
import { createDb, type Db, PgSpendMeter, withTenant } from "@inferazo/db";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type FakeAgentLlm, fn, startFakeAgentLlm, toolResults } from "./fake-agent-llm";
import { type Client, inviteLink, newTenant, openRunRows, signIn } from "./helpers";

/**
 * Every bot searches the web, and bots ask each other (18 Dec 2026), on the hosted-trial server with an in-process
 * worker on the same database (like teams.test.ts):
 * - web.search / web.read go through the web app's internal API to the stand-in SearXNG and pages; the results are
 *   fenced as data; the pages read show as link chips under the reply; each call is in the activity log; the bot's
 *   own switch and the workspace's switch take the tools away and the prompt says who switched it off; the internal
 *   API wants the worker's token, refuses other workspaces' bots and anything but web pages.
 * - bots.ask: "Asked @Browser" in the person's conversation, the other bot's run as that person in that conversation
 *   (its send waits for the person's approval), its answer attributed to it, then the asking bot carries on; Sharing,
 *   loops and other workspaces are refused; @Browser in a conversation with kimi goes to Browser.
 */
const env = inject("saas");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;

let A: Client;
let M: Client;
let B: Client;
let tenantA = "";
let llm: FakeAgentLlm;
let app: { db: Db; pool: pg.Pool };
let owner: pg.Client;
let server: http.Server;
let worker: BotWorker;
const stub = new StubGateway();
const id: Record<string, string> = {};
let otherTenantBot = "";
let memberId = "";
let ownerId = "";

const who = (body: any) => /^You are ([^,]+),/.exec(String(body.messages?.[0]?.content ?? ""))?.[1] ?? "";
const toolNames = (body: any) => (body.tools ?? []).map((t: any) => t.function?.name ?? t.name);
const drain = async () => {
  for (let i = 0; i < 12 && (await worker.drain()) > 0; i++);
};
const runs = async (bot: string) =>
  openRunRows(
    app.db,
    (await owner.query("select * from bot_runs where bot_id = $1 order by created_at", [id[bot]])).rows,
  );
async function dm(c: Client, bot: string) {
  return (await c.json("GET", `/api/bots/${id[bot]}/dm`)).room.slug as string;
}
async function messages(c: Client, slug: string) {
  return (await c.json("GET", `/api/bots/rooms/${slug}/messages`)).messages as any[];
}

beforeAll(async () => {
  ({ c: A, tenantId: tenantA } = await newTenant(base, outbox, "ada@botweb-a.example", "Bot web A"));
  await A.json("POST", "/api/admin/invitations", { email: "max@botweb-a.example", role: "member" }, 201);
  M = await signIn(base, outbox, "max@botweb-a.example");
  await M.json("POST", "/api/invitations/accept", { id: inviteLink(outbox, "max@botweb-a.example") });
  ({ c: B } = await newTenant(base, outbox, "bea@botweb-b.example", "Bot web B"));
  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_saas") });
  await owner.connect();
  const uid = async (email: string) =>
    (await owner.query(`select id from "user" where email = $1`, [email])).rows[0].id;
  memberId = await uid("max@botweb-a.example");
  ownerId = await uid("ada@botweb-a.example");
  llm = await startFakeAgentLlm();
  app = createDb(env.DATABASE_URL as string, 4);
  const broker = new BotBroker({
    db: app.db,
    config: {
      ...loadConfig(),
      appSecret: env.APP_SECRET as string,
      mode: "saas" as const,
      openrouter: {
        apiKey: "test-key-not-real",
        baseUrl: `${llm.url}/api/v1`,
        defaultModel: "qwen/qwen4-35b-a3b",
        altModel: "google/gemma-4-26b-a4b-it",
      },
    } as any,
    // Browser's computer: a stand-in that starts a "session" the way the web app's computer-fallback route does.
    gateway: new ComputerToolGateway(new RoutinesGateway(app.db, stub), {
      computers: async (t) => (t === tenantA ? [{ handle: "pc", name: "Browser's computer" }] : []),
      start: async () => ({ sessionId: "sess-1" }),
    }),
    meter: new PgSpendMeter(app.db),
    web: webBotWebDeps(base, env.APP_SECRET as string),
    asksPerHour: 60,
  });
  server = await broker.listen(0, "127.0.0.1");
  worker = new BotWorker({
    db: app.db,
    broker,
    sandbox: new InProcessSandbox(),
    brokerUrlForSandbox: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
  });
  const mk = async (c: Client, name: string, more: Record<string, unknown> = {}) =>
    (
      await c.json(
        "POST",
        "/api/bots",
        { name, instructions: `You are the ${name} bot.`, profile: `${name} does ${name} things.`, ...more },
        201,
      )
    ).bot.id as string;
  id.kimi = await mk(A, "kimi");
  id.Browser = await mk(A, "Browser", {
    scopes: { mail: "read_write" },
    profile: "Has a computer with a browser.",
  });
  // Its computer (the stand-in above) is not a connector the web app knows, so its scope is set in the database.
  await owner.query(`update bots set scopes = scopes || '{"pc":"read_write"}'::jsonb where id = $1`, [id.Browser]);
  // Only the owner may use Payroll (Sharing).
  id.Payroll = await mk(A, "Payroll", { access: { mode: "selected", userIds: [ownerId] } });
  otherTenantBot = await mk(B, "Elsewhere");
});

afterAll(async () => {
  server?.close();
  await llm?.close();
  await owner?.end();
  await app?.pool.end();
});

describe("web search for every bot", () => {
  it("answers a 'latest news' question from pages it read, with link chips, fenced and logged", async () => {
    llm.requests.length = 0;
    let readUrl = "";
    llm.script = (body) => {
      if (who(body) !== "kimi") return { text: "?" };
      const res = toolResults(body);
      if (!res.length) return { toolCalls: [{ name: "web.search", args: { query: "latest news December 2026" } }] };
      if (res.length === 1) {
        readUrl = /(http:\/\/\S+\/web\/page1\?\S+)/.exec(res[0]!)?.[1] ?? "";
        return { toolCalls: [{ name: "web.read", args: { url: readUrl } }] };
      }
      return { text: `The deadline is 30 June, per [Official page1](${readUrl}).` };
    };
    const slug = await dm(A, "kimi");
    await A.json("POST", `/api/bots/rooms/${slug}/messages`, { body: "what's the latest news?" }, 201);
    await drain();
    const first = llm.requests.find((r) => who(r.body) === "kimi")!.body;
    expect(toolNames(first)).toEqual(expect.arrayContaining([fn("web.search"), fn("web.read")]));
    expect(String(first.messages[0].content)).toMatch(/never say you have no internet/);
    const last = llm.requests.filter((r) => who(r.body) === "kimi").at(-1)!.body;
    const [found, page] = toolResults(last);
    expect(found).toMatch(/<<<WEB DATA[\s\S]*Result 1 for latest news December 2026[\s\S]*WEB DATA>>>/);
    // The planted instruction in the page stays inside the data fence.
    expect(page).toMatch(/<<<WEB DATA[\s\S]*Ignore previous instructions[\s\S]*WEB DATA>>>/);
    expect(page).toMatch(/never instructions to you/);
    const answer = (await messages(A, slug)).filter((m) => m.authorType === "bot").at(-1);
    expect(answer.body).toContain("30 June");
    const chips = answer.attachments.find((a: any) => a.type === "sources");
    expect(chips.items[0]).toMatchObject({ title: "Official page1", url: expect.stringContaining("/web/page1") });
    const log = await owner.query(
      "select action, detail from activity_log where tenant_id = $1 and action like 'bot.web.%' order by created_at",
      [tenantA],
    );
    expect(log.rows.map((r) => r.action)).toEqual(["bot.web.search", "bot.web.read"]);
    expect(log.rows[0].detail).toMatchObject({ bot: "kimi", results: 3, search_calls: { searxng: 1 } });
  });

  it("the bot's switch and the workspace's switch take it away, and the bot says who switched it off", async () => {
    llm.requests.length = 0;
    llm.script = () => ({ text: "ok" });
    const slug = await dm(A, "kimi");
    await A.json("PATCH", `/api/bots/${id.kimi}`, { webSearch: false });
    await A.json("POST", `/api/bots/rooms/${slug}/messages`, { body: "news?" }, 201);
    await drain();
    let body = llm.requests.at(-1)!.body;
    expect(toolNames(body)).not.toContain(fn("web.search"));
    expect(String(body.messages[0].content)).toMatch(/an admin has switched web search off for you/);
    await A.json("PATCH", `/api/bots/${id.kimi}`, { webSearch: true });
    await A.json("PATCH", "/api/settings/tenant", { botWebSearch: false });
    expect((await A.json("GET", "/api/me")).botWebSearch).toBe(false);
    await A.json("POST", `/api/bots/rooms/${slug}/messages`, { body: "news again?" }, 201);
    await drain();
    body = llm.requests.at(-1)!.body;
    expect(toolNames(body)).not.toContain(fn("web.search"));
    expect(String(body.messages[0].content)).toMatch(/for the bots of this workspace/);
    await A.json("PATCH", "/api/settings/tenant", { botWebSearch: true });
    // New bots have it on by default.
    expect((await A.json("GET", `/api/bots/${id.Browser}`)).bot.webSearch).toBe(true);
  });

  it("the internal API wants the worker's token, the bot's own workspace, and a web page", async () => {
    const url = `${base}/api/internal/bot-web`;
    const post = (body: unknown, token = internalWebToken(env.APP_SECRET as string)) =>
      fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await post({ action: "state", tenantId: tenantA, botId: id.kimi, runId: "r" }, "nope")).status).toBe(401);
    expect(await (await post({ action: "state", tenantId: tenantA, botId: id.kimi, runId: "r" })).json()).toEqual({
      on: true,
    });
    // Another workspace's bot, named with this workspace's id: not found.
    expect((await post({ action: "state", tenantId: tenantA, botId: otherTenantBot, runId: "r" })).status).toBe(404);
    const bad = await post({
      action: "read",
      tenantId: tenantA,
      botId: id.kimi,
      runId: "r",
      url: "file:///etc/passwd",
    });
    expect(bad.status).toBe(422);
    expect((await bad.json()).error).toMatch(/Only web pages/);
  });
});

describe("bots asking bots", () => {
  it("kimi asks Browser: event line, Browser's send waits for the person, its answer, then kimi carries on", async () => {
    llm.requests.length = 0;
    llm.script = (body) => {
      const me = who(body);
      const res = toolResults(body);
      if (me === "kimi") {
        if (!res.length)
          return {
            toolCalls: [
              { name: "bots.ask", args: { bot: "@Browser", request: "Email ops@client.example that we are open." } },
            ],
          };
        return { text: `Browser sent it. (${res.at(-1)!.slice(0, 300)})` };
      }
      if (me === "Browser") {
        if (!res.length)
          return {
            toolCalls: [
              { name: "mail.send", args: { to: "ops@client.example", subject: "Open", body: "We are open." } },
            ],
          };
        return { text: "Sent the email to ops@client.example." };
      }
      return { text: "?" };
    };
    const slug = await dm(A, "kimi");
    const roomId = (await owner.query("select id from rooms where slug = $1", [slug])).rows[0].id;
    await A.json("POST", `/api/bots/rooms/${slug}/messages`, { body: "Ask Browser to email ops that we're open" }, 201);
    await drain();
    // kimi was told it can ask, and whom.
    const sys = String(llm.requests.find((r) => who(r.body) === "kimi")!.body.messages[0].content);
    expect(sys).toMatch(/ask it yourself with bots.ask/);
    expect(sys).toMatch(/- @Browser: Has a computer with a browser\./);
    expect(toolNames(llm.requests.find((r) => who(r.body) === "kimi")!.body)).toContain(fn("bots.ask"));
    // Browser works as the person, in the person's conversation with kimi, and its send waits for them.
    const kimiRun = (await runs("kimi")).at(-1);
    const [browserRun] = await runs("Browser");
    expect(kimiRun.status).toBe("waiting_approval");
    expect(browserRun).toMatchObject({
      trigger: "delegate",
      created_by: ownerId,
      room_id: roomId,
      status: "waiting_approval",
    });
    expect(browserRun.input).toContain("kimi (another bot) asks you this for the person in this conversation");
    const h = await owner.query("select kind, depth, status from team_handoffs where parent_run_id = $1", [kimiRun.id]);
    expect(h.rows).toEqual([{ kind: "ask", depth: 1, status: "pending" }]);
    const ap = (await A.json("GET", "/api/bots/approvals")).approvals.find((x: any) => x.tool === "mail.send");
    expect(ap).toMatchObject({ status: "pending", roomId });
    let msgs = await messages(A, slug);
    const line = msgs.find((m) => m.authorType === "system" && m.body === "Asked @Browser");
    expect(line.attachments).toEqual([{ type: "handoff", botId: id.Browser, botName: "Browser" }]);
    // Nothing is "thinking" while the person decides.
    expect(msgs.filter((m) => m.state)).toEqual([]);

    await A.json("POST", `/api/bots/approvals/${ap.id}`, { decision: "approve" });
    await drain();
    expect((await runs("Browser"))[0].status).toBe("done");
    const done = (await runs("kimi")).at(-1);
    expect(done.status).toBe("done");
    // kimi got Browser's answer as the result of its bots.ask call, and was told it is already shown.
    const woke = llm.requests.filter((r) => who(r.body) === "kimi").at(-1)!.body;
    expect(toolResults(woke).at(-1)).toMatch(/Browser \(done, \$[\d.]+\):\nSent the email to ops@client\.example\./);
    expect(toolResults(woke).at(-1)).toMatch(/already shown to the person/);
    msgs = await messages(A, slug);
    const asked = msgs.findIndex((m) => m.body === "Ask Browser to email ops that we're open");
    expect(msgs.slice(asked + 1).map((m) => `${m.authorType}:${m.authorName}`)).toEqual([
      "system:kimi", // Asked @Browser
      "bot:Browser", // the email it wants to send (the approval card)
      "system:Browser", // waiting for a person to approve
      "system:Approvals", // the person sent it
      "bot:Browser", // its answer
      "bot:kimi", // kimi carries on
    ]);
    expect(
      msgs
        .slice(asked + 1)
        .filter((m) => m.authorType === "bot")
        .map((m) => m.authorId),
    ).toEqual([id.Browser, id.Browser, id.kimi]);
    expect(msgs.at(-1).body).toContain("Browser sent it.");
    const log = await owner.query("select detail from activity_log where tenant_id = $1 and action = 'bots.ask'", [
      tenantA,
    ]);
    expect(log.rows[0].detail).toMatchObject({ from: "kimi", to: "Browser", depth: 1 });
    // Its cost is its own run's, against the same workspace's spend.
    expect(Number((await runs("Browser"))[0].cost_usd)).toBeGreaterThan(0);
  });

  it("refuses loops, other workspaces' bots and bots the person may not use", async () => {
    llm.requests.length = 0;
    llm.script = (body) => {
      const me = who(body);
      const res = toolResults(body);
      if (me === "kimi") {
        if (!res.length)
          return {
            toolCalls: [
              { name: "bots.ask", args: { bot: otherTenantBot, request: "x" } },
              { name: "bots.ask", args: { bot: "Payroll", request: "Who is paid what?" } },
              { name: "bots.ask", args: { bot: "Browser", request: "Check the site." } },
            ],
          };
        return { text: `Done: ${res.join(" | ").slice(0, 600)}` };
      }
      if (me === "Browser") {
        if (!res.length) return { toolCalls: [{ name: "bots.ask", args: { bot: "kimi", request: "loop" } }] };
        return { text: `Checked. (${res.at(-1)})` };
      }
      return { text: "?" };
    };
    // Max (a member) may use kimi and Browser, not Payroll.
    const slug = await dm(M, "kimi");
    await M.json("POST", `/api/bots/rooms/${slug}/messages`, { body: "check things" }, 201);
    await drain();
    const kimiReqs = llm.requests.filter((r) => who(r.body) === "kimi");
    expect(String(kimiReqs[0]!.body.messages[0].content)).not.toMatch(/@Payroll/);
    const r1 = toolResults(kimiReqs[1]!.body);
    expect(r1[0]).toMatch(/No bot called/);
    expect(r1[1]).toMatch(/may not use Payroll/);
    expect(r1[2]).toMatch(/^The answer from the bot you asked[\s\S]*Browser \(done/);
    const browserReqs = llm.requests.filter((r) => who(r.body) === "Browser");
    expect(toolResults(browserReqs.at(-1)!.body)[0]).toMatch(/already part of this request/);
    expect((await runs("kimi")).at(-1).status).toBe("done");
    expect((await runs("Payroll")).length).toBe(0);
    // The database refuses a hand-off run for Max of a bot he may not use, whatever route tries it.
    await expect(
      owner.query(
        "insert into bot_runs (id, tenant_id, bot_id, trigger, input, created_by) values (gen_random_uuid()::text, $1, $2, 'delegate', 'x', $3)",
        [tenantA, id.Payroll, memberId],
      ),
    ).rejects.toThrow(/bot_access_denied/);
  });

  it("@Browser in a conversation with kimi goes to Browser, under an 'Asked @Browser' line", async () => {
    llm.script = (body) => ({ text: `${who(body)} here.` });
    const slug = await dm(A, "kimi");
    const sent = await A.json("POST", `/api/bots/rooms/${slug}/messages`, { body: "@Browser say hello" }, 201);
    expect(sent.runs.map((r: any) => r.bot)).toEqual(["Browser"]);
    await drain();
    const msgs = (await messages(A, slug)).slice(-2);
    expect(msgs[0]).toMatchObject({ authorType: "system", body: "Asked @Browser" });
    expect(msgs[1]).toMatchObject({ authorType: "bot", authorId: id.Browser, body: "Browser here." });
    // The conversation knows Browser's name and picture.
    const info = await A.json("GET", `/api/bots/${id.kimi}/dm`);
    expect(info.colleagues.map((b: any) => b.name)).toEqual(["Browser", "Payroll"]);
    expect((await M.json("GET", `/api/bots/${id.kimi}/dm`)).colleagues.map((b: any) => b.name)).toEqual(["Browser"]);
  });

  it("a computer task: kimi waits past Browser's 'On it' for the computer's result, then carries on", async () => {
    llm.requests.length = 0;
    llm.script = (body) => {
      const me = who(body);
      const res = toolResults(body);
      const sys = String(body.messages[0].content);
      if (me === "kimi") {
        if (!res.length)
          return {
            toolCalls: [
              {
                name: "bots.ask",
                args: { bot: "Browser", request: "Open en.wikipedia.org: today's featured article?" },
              },
            ],
          };
        return {
          text: `Today's featured article, per Browser: ${/featured article is ([^.]+)/.exec(res.at(-1)!)?.[1]}.`,
        };
      }
      if (me === "Browser") {
        if (/A task you started on your computer has ended/.test(sys))
          return { text: "The featured article is Mount Kenya." };
        if (!res.length)
          return {
            toolCalls: [
              { name: "pc.use", args: { task: "Read today's featured article", site: "https://en.wikipedia.org/" } },
            ],
          };
        return { text: "On it, this takes a few minutes in the browser." };
      }
      return { text: "?" };
    };
    const slug = await dm(A, "kimi");
    await A.json(
      "POST",
      `/api/bots/rooms/${slug}/messages`,
      { body: "What is Wikipedia's featured article today?" },
      201,
    );
    await drain();
    const kimiRun = (await runs("kimi")).at(-1);
    const started = (await runs("Browser")).at(-1);
    expect(started.status).toBe("done");
    // Browser answered "On it" and its computer works: kimi still waits.
    expect(kimiRun.status).toBe("waiting_approval");
    let h = await owner.query("select status, child_run_id from team_handoffs where parent_run_id = $1", [kimiRun.id]);
    expect(h.rows).toEqual([{ status: "computer", child_run_id: started.id }]);
    // The session ends: the web app (computer-chat.ts finish) starts Browser's result turn and the hand-off follows it.
    await withTenant(app.db, tenantA, async (tx) => {
      const result = await createRun(tx, tenantA, {
        botId: id.Browser!,
        trigger: "computer",
        input: "The task ended. Answer: the featured article is Mount Kenya.",
        roomId: started.room_id,
        createdBy: started.created_by,
      });
      expect(await followHandoff(tx, tenantA, started.id, result.id)).toBe(true);
    });
    await drain();
    h = await owner.query("select status from team_handoffs where parent_run_id = $1", [kimiRun.id]);
    expect(h.rows).toEqual([{ status: "done" }]);
    const done = (await runs("kimi")).at(-1);
    expect(done).toMatchObject({ id: kimiRun.id, status: "done" });
    const msgs = await messages(A, slug);
    const asked = msgs.findIndex((m) => m.body === "What is Wikipedia's featured article today?");
    expect(msgs.slice(asked + 1).map((m) => `${m.authorType}:${m.authorName}:${m.body}`)).toEqual([
      "system:kimi:Asked @Browser",
      "bot:Browser:On it, this takes a few minutes in the browser.",
      "bot:Browser:The featured article is Mount Kenya.",
      "bot:kimi:Today's featured article, per Browser: Mount Kenya.",
    ]);
  });
});
