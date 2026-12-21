import { generateKeyPairSync } from "node:crypto";
import type http from "node:http";
import {
  BotBroker,
  BotWorker,
  GitHubGateway,
  githubSignature,
  httpChatSender,
  InProcessSandbox,
  RoutinesGateway,
  StubGateway,
  slackSignature,
} from "@inferazo/bots";
import { type AppConfig, loadConfig } from "@inferazo/core";
import { chatEvents, createDb, type Db, PgSpendMeter, withTenant } from "@inferazo/db";
import { installKey } from "@inferazo/gateway";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { SlackSockets } from "../../apps/worker/src/chat";
import { type FakeAgentLlm, startFakeAgentLlm, toolResults } from "./fake-agent-llm";
import { type Client, newTenant, signIn } from "./helpers";

/**
 * Teams and Slack end to end against stand-ins of Slack's Web API and Microsoft's Bot Framework (fake-chat.ts):
 * signature and JWT checks, channel → room mapping, the answer in-thread, approval buttons only approvers can
 * press, direct messages, loops, isolation, and Slack Socket Mode through the worker on-prem.
 */
const saas = inject("saas");
const onprem = inject("onprem");
const fake = inject("chat");
const base = saas.APP_URL as string;

let A: Client;
let B: Client;
let tenantA = "";
let llm: FakeAgentLlm;
let app: { db: Db; pool: import("pg").Pool };
let server: http.Server;
let worker: BotWorker;
let botId = "";
let roomId = "";
let annId = "";

const cfg = () =>
  ({
    ...loadConfig(),
    mode: "saas" as const,
    openrouter: {
      apiKey: "test-key-not-real",
      baseUrl: `${llm.url}/api/v1`,
      defaultModel: "qwen/qwen4-35b-a3b",
      altModel: "google/gemma-4-26b-a4b-it",
    },
  }) as AppConfig;

const sent = async () =>
  (await (await fetch(`${fake}/__requests`)).json()) as {
    requests: { path: string; auth: string; body: any }[];
    acks: string[];
  };
const clearSent = () => fetch(`${fake}/__requests`, { method: "DELETE" });

const SIGNING = "slack-signing-secret-for-tests";
async function slack(connId: string, path: "events" | "actions", body: string, secret = SIGNING) {
  const ts = String(Math.floor(Date.now() / 1000));
  return fetch(`${base}/api/chat/slack/${connId}/${path}`, {
    method: "POST",
    headers: {
      "content-type": path === "events" ? "application/json" : "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": ts,
      "x-slack-signature": slackSignature(secret, ts, body),
    },
    body,
  });
}
let evN = 0;
const mention = (text: string, over: Record<string, unknown> = {}, event: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "event_callback",
    team_id: "T0TEST01",
    event_id: `Ev${++evN}${Date.now()}`,
    event: { type: "app_mention", user: "U0ASKER1", text, channel: "C0MAPPED1", ts: `17000${evN}.0001`, ...event },
    ...over,
  });

const TEAMS_APP = "11111111-2222-3333-4444-555555555555";
const MS_TENANT = "99999999-8888-7777-6666-555555555555";
async function teams(connId: string, activity: Record<string, unknown>, claims: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const { token } = await (
    await fetch(`${fake}/__sign`, {
      method: "POST",
      body: JSON.stringify({
        claims: {
          iss: "https://api.botframework.com",
          aud: TEAMS_APP,
          exp: now + 600,
          nbf: now - 5,
          serviceurl: `${fake}/bf/service/`,
          ...claims,
        },
      }),
    })
  ).json();
  return fetch(`${base}/api/chat/teams/${connId}/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(activity),
  });
}
let actN = 0;
const teamsMsg = (text: string, over: Record<string, unknown> = {}) => ({
  type: "message",
  id: `act-${++actN}-${Date.now()}`,
  channelId: "msteams",
  serviceUrl: `${fake}/bf/service/`,
  text,
  from: { id: "29:user-1", name: "Ann Ops", aadObjectId: "aad-ann" },
  recipient: { id: "28:bot" },
  conversation: { id: "19:chan@thread.tacv2;messageid=1", conversationType: "channel", tenantId: MS_TENANT },
  channelData: { channel: { id: "19:chan@thread.tacv2" }, tenant: { id: MS_TENANT } },
  ...over,
});

beforeAll(async () => {
  ({ c: A, tenantId: tenantA } = await newTenant(base, saas.MAIL_OUTBOX_DIR as string, "ann@chat-a.example", "Chat A"));
  ({ c: B } = await newTenant(base, saas.MAIL_OUTBOX_DIR as string, "bob@chat-b.example", "Chat B"));
  llm = await startFakeAgentLlm();
  app = createDb(saas.DATABASE_URL as string, 4);
  const broker = new BotBroker({
    db: app.db,
    config: cfg(),
    gateway: new GitHubGateway(new RoutinesGateway(app.db, new StubGateway(), "saas"), {
      db: app.db,
      key: installKey({ APP_SECRET: saas.APP_SECRET }),
      apiUrl: `${fake}/gh`,
    }),
    meter: new PgSpendMeter(app.db),
  });
  server = await broker.listen(0, "127.0.0.1");
  worker = new BotWorker({
    db: app.db,
    broker,
    sandbox: new InProcessSandbox(),
    brokerUrlForSandbox: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    mode: "saas",
    chatSender: httpChatSender({
      key: installKey({ APP_SECRET: saas.APP_SECRET }),
      slackApi: `${fake}/slack`,
      botFrameworkTokenUrl: `${fake}/bf/token/{tenant}`,
      serviceHosts: [new URL(fake).host],
      appUrl: base,
    }),
  });
  botId = (await A.json("POST", "/api/bots", { name: "Clerk", instructions: "Help the team." }, 201)).bot.id;
  await A.json("GET", "/api/bots/rooms/general/messages");
  const page = await A.json("GET", "/api/chat");
  roomId = page.rooms.find((r: any) => r.slug === "general").id;
  annId = page.members.find((m: any) => m.email === "ann@chat-a.example").userId;
});

afterAll(async () => {
  server?.close();
  await llm?.close();
  await app?.pool.end();
});

describe("Slack", () => {
  let conn = "";
  it("an admin connects a Slack app and maps a channel; secrets never come back; other workspaces see nothing", async () => {
    const r = await A.json(
      "POST",
      "/api/chat",
      {
        provider: "slack",
        botToken: "xoxb-test-bot-token",
        signingSecret: SIGNING,
        botUserId: "U0BOTUSER",
        approvers: "U0BOSS001",
        defaultBotId: botId,
      },
      201,
    );
    conn = r.connection.id;
    expect(r.connection.endpoints.events).toBe(`${base}/api/chat/slack/${conn}/events`);
    expect(JSON.stringify(r)).not.toContain("xoxb-");
    expect(JSON.stringify(r)).not.toContain(SIGNING);
    expect((await A.post("/api/chat", { provider: "slack", socketMode: true, appToken: "xapp-1" })).status).toBe(400);
    await A.json("POST", `/api/chat/${conn}/links`, { externalChannel: "C0MAPPED1", label: "#ops", roomId }, 201);
    // Only linked members ask on Slack by default; the admin links U0ASKER1 to Ann.
    expect(r.connection.askers).toBe("members");
    await A.json(
      "POST",
      `/api/chat/${conn}/people`,
      { externalUser: "U0ASKER1", externalLabel: "Ann", userId: annId },
      201,
    );
    expect((await B.post(`/api/chat/${conn}/people`, { externalUser: "U0X", userId: annId })).status).toBe(404);
    expect((await A.post(`/api/chat/${conn}/people`, { externalUser: "U0X", userId: "not-a-member" })).status).toBe(
      400,
    );
    expect((await B.json("GET", "/api/chat")).connections).toEqual([]);
    expect((await B.patch(`/api/chat/${conn}`, { approvers: "U0EVIL" })).status).toBe(404);
    expect((await B.post(`/api/chat/${conn}/links`, { externalChannel: "C0X", roomId })).status).toBe(404);
  });

  it("refuses unsigned or wrongly signed requests and answers Slack's URL check", async () => {
    const body = mention("<@U0BOTUSER> hi");
    expect((await fetch(`${base}/api/chat/slack/${conn}/events`, { method: "POST", body })).status).toBe(401);
    expect((await slack(conn, "events", body, "wrong-secret")).status).toBe(401);
    const v = await slack(conn, "events", JSON.stringify({ type: "url_verification", challenge: "abc123" }));
    expect(await v.json()).toEqual({ challenge: "abc123" });
    expect(
      (await fetch(`${base}/api/chat/slack/00000000-0000-0000-0000-000000000000/events`, { method: "POST" })).status,
    ).toBe(404);
  });

  it("an @mention in a mapped channel is answered in its thread by the room's bot", async () => {
    await clearSent();
    llm.script = () => ({ text: "The deploy finished at 14:02." });
    const body = mention("<@U0BOTUSER> did the deploy finish?");
    const r = await (await slack(conn, "events", body)).json();
    expect(r).toMatchObject({ status: "started" });
    // Slack retries: the same event_id starts nothing.
    expect(await (await slack(conn, "events", body)).json()).toMatchObject({ status: "duplicate" });
    await worker.drain();
    const posts = (await sent()).requests.filter((q) => q.path === "/slack/chat.postMessage");
    expect(posts).toHaveLength(1);
    const ev = JSON.parse(body).event;
    expect(posts[0]!.body).toMatchObject({
      channel: "C0MAPPED1",
      thread_ts: ev.ts,
      text: "The deploy finished at 14:02.",
    });
    const room = await A.json("GET", "/api/bots/rooms/general/messages");
    expect(room.messages.map((m: any) => m.body)).toEqual(
      expect.arrayContaining(["did the deploy finish?", "The deploy finished at 14:02."]),
    );
    expect(JSON.stringify(llm.requests.at(-1)!.body.messages)).toContain("in a Slack channel");
  });

  it("never answers bots (itself included), edits or unmapped channels", async () => {
    await clearSent();
    const bot = await slack(conn, "events", mention("loop?", {}, { bot_id: "B1", user: "U0BOTUSER" }));
    expect(await bot.json()).toMatchObject({ ignored: expect.any(String) });
    const edit = await slack(conn, "events", mention("edit", {}, { subtype: "message_changed" }));
    expect(await edit.json()).toMatchObject({ ignored: expect.any(String) });
    const other = await slack(conn, "events", mention("<@U0BOTUSER> hi", {}, { channel: "C0OTHER01" }));
    expect(await other.json()).toMatchObject({ status: "refused", reason: "This channel is not mapped to a room" });
    expect((await sent()).requests.filter((q) => q.path === "/slack/chat.postMessage")).toEqual([]);
    const team = await slack(conn, "events", mention("<@U0BOTUSER> hi", { team_id: "T0OTHER9" }));
    expect(await team.json()).toEqual({ ignored: "another Slack workspace" });
  });

  it("a direct message goes to the default bot", async () => {
    llm.script = () => ({ text: "Hello from the DM." });
    const r = await slack(
      conn,
      "events",
      mention("hello there", {}, { type: "message", channel_type: "im", channel: "D0DIRECT1" }),
    );
    expect(await r.json()).toMatchObject({ status: "started" });
    await worker.drain();
    const post = (await sent()).requests.filter((q) => q.path === "/slack/chat.postMessage").at(-1)!;
    expect(post.body).toMatchObject({ channel: "D0DIRECT1", text: "Hello from the DM." });
    expect(post.body.thread_ts).toBeUndefined();
  });

  it("someone not linked is refused and privately sent a link; the number from that page links them", async () => {
    await clearSent();
    const r = await slack(conn, "events", mention("<@U0BOTUSER> hi", {}, { user: "U0NEWBIE1" }));
    expect(await r.json()).toMatchObject({ status: "refused", reason: "Not linked to an Inferazo member" });
    // In a channel: a message only they see, never in the thread.
    const q = (await sent()).requests;
    expect(q.filter((x) => x.path === "/slack/chat.postMessage")).toEqual([]);
    const eph = q.find((x) => x.path === "/slack/chat.postEphemeral")!;
    expect(eph.body.user).toBe("U0NEWBIE1");
    const url = String(eph.body.text).match(/https?:\/\/\S+\/chat-link\/(\S+?)\/(\S+?)(?=\s)/)!;
    expect(url[1]).toBe(conn);
    // Another workspace can't open it; the signed-in member gets a number.
    expect((await B.post(`/api/chat-link/${conn}/${url[2]}`, {})).status).toBe(404);
    const { pin } = await A.json("POST", `/api/chat-link/${conn}/${url[2]}`, {});
    expect(pin).toMatch(/^\d{6}$/);
    // The number from someone else's chat account, or a wrong number, links nobody.
    const dm = (user: string, text: string) =>
      slack(conn, "events", mention(text, {}, { type: "message", channel_type: "im", channel: "D0NEW0001", user }));
    expect(await (await dm("U0OTHER01", pin)).json()).toMatchObject({ status: "refused" });
    const wrong = pin === "000000" ? "000001" : "000000";
    expect(await (await dm("U0NEWBIE1", wrong)).json()).toMatchObject({ status: "refused" });
    expect(await (await dm("U0NEWBIE1", pin)).json()).toMatchObject({ status: "linked" });
    const page = await A.json("GET", "/api/chat");
    expect(page.people.find((x: any) => x.externalUser === "U0NEWBIE1")).toMatchObject({
      userId: annId,
      source: "self",
    });
    // The link is spent.
    expect((await A.post(`/api/chat-link/${conn}/${url[2]}`, {})).status).toBe(404);
    const id = page.people.find((x: any) => x.externalUser === "U0NEWBIE1").id;
    await A.json("DELETE", `/api/chat/${conn}/people/${id}`);
  });

  it("an approval's buttons go to the asker alone in a channel; strangers can't press; then the bot finishes", async () => {
    await clearSent();
    llm.script = (body) =>
      toolResults(body).length === 0
        ? {
            toolCalls: [
              {
                name: "routines.create_trigger",
                args: { name: "Deploy hook", kind: "webhook", instructions: "Tell the room." },
              },
            ],
          }
        : { text: "The trigger is set up." };
    await slack(conn, "events", mention("<@U0BOTUSER> start when deploys finish"));
    await worker.drain();
    // The thread says it is waiting, with a link to Approvals; the buttons go to the asker (an admin) only.
    const thread = (await sent()).requests.find((q) => q.path === "/slack/chat.postMessage")!;
    expect(thread.body.blocks).toBeUndefined();
    expect(thread.body.text).toContain(`${base}/approvals`);
    const card = (await sent()).requests.find((q) => q.path === "/slack/chat.postEphemeral")!;
    expect(card.body.user).toBe("U0ASKER1");
    const actions = card.body.blocks.find((b: any) => b.type === "actions");
    const approvalId = actions.elements[0].value;
    expect(actions.elements.map((e: any) => e.action_id)).toEqual(["iz_approve", "iz_reject"]);
    const press = (user: string, action = "iz_approve", value = approvalId) =>
      slack(
        conn,
        "actions",
        new URLSearchParams({
          payload: JSON.stringify({
            type: "block_actions",
            user: { id: user },
            team: { id: "T0TEST01" },
            actions: [{ action_id: action, value }],
            response_url: `${fake}/slack/response/${user}`,
          }),
        }).toString(),
      );
    expect((await press("U0STRANGE1")).status).toBe(200);
    const denied = (await sent()).requests.find((q) => q.path === "/slack/response/U0STRANGE1")!;
    expect(denied.body).toMatchObject({ response_type: "ephemeral", text: expect.stringMatching(/Only an admin/) });
    expect((await A.json("GET", "/api/bots/approvals")).approvals.map((a: any) => a.id)).toContain(approvalId);
    await press("U0BOSS001");
    const ok = (await sent()).requests.find((q) => q.path === "/slack/response/U0BOSS001")!;
    expect(ok.body).toMatchObject({ replace_original: true, text: expect.stringMatching(/approved/) });
    await worker.drain();
    const last = (await sent()).requests.filter((q) => q.path === "/slack/chat.postMessage").at(-1)!;
    expect(last.body.text).toBe("The trigger is set up.");
    expect((await A.json("GET", "/api/bots/routines")).routines.map((r: any) => r.name)).toContain("Deploy hook");
    // A second press, and a press for an approval this connection never showed, change nothing.
    await press("U0BOSS001");
    expect((await sent()).requests.filter((q) => q.path === "/slack/response/U0BOSS001").at(-1)!.body.text).toMatch(
      /already decided/,
    );
    const acts = (await A.json("GET", "/api/activity")).activity.map((a: any) => a.action);
    expect(acts).toEqual(
      expect.arrayContaining([
        "chat.connect",
        "chat.link",
        "chat.message",
        "bot.approval.approve",
        "chat.identity_link",
        "chat.identity_unlink",
      ]),
    );
  });

  it("the Slack manifest has this connection's addresses (admins of this workspace only)", async () => {
    const m = await A.req("GET", `/api/chat/${conn}/manifest`);
    expect(m.status).toBe(200);
    const j = await m.json();
    expect(j.settings.event_subscriptions.request_url).toBe(`${base}/api/chat/slack/${conn}/events`);
    expect(j.oauth_config.scopes.bot).toContain("app_mentions:read");
    expect((await B.req("GET", `/api/chat/${conn}/manifest`)).status).toBe(404);
  });
});

describe("Microsoft Teams", () => {
  let conn = "";
  it("an admin connects a Teams bot and maps a channel", async () => {
    expect((await A.post("/api/chat", { provider: "teams" })).status).toBe(400);
    const r = await A.json(
      "POST",
      "/api/chat",
      {
        provider: "teams",
        appId: TEAMS_APP,
        appPassword: "teams-app-password",
        msTenantId: MS_TENANT,
        approvers: ["aad-boss"],
        defaultBotId: botId,
      },
      201,
    );
    conn = r.connection.id;
    expect(r.connection.endpoints.messaging).toBe(`${base}/api/chat/teams/${conn}/messages`);
    await A.json(
      "POST",
      `/api/chat/${conn}/people`,
      { externalUser: "aad-ann", externalLabel: "Ann", userId: annId },
      201,
    );
    const pkg = await A.req("GET", `/api/chat/${conn}/manifest`);
    expect(pkg.headers.get("content-type")).toBe("application/zip");
    expect(JSON.stringify(r)).not.toContain("teams-app-password");
    await A.json("POST", `/api/chat/${conn}/links`, { externalChannel: "19:chan@thread.tacv2", roomId }, 201);
  });

  it("refuses requests without a valid Bot Framework token", async () => {
    const msg = teamsMsg("<at>Clerk</at> hi");
    const none = await fetch(`${base}/api/chat/teams/${conn}/messages`, { method: "POST", body: JSON.stringify(msg) });
    expect(none.status).toBe(401);
    expect((await teams(conn, msg, { aud: "another-app" })).status).toBe(401);
    expect((await teams(conn, msg, { serviceurl: "https://evil.example/" })).status).toBe(401);
    expect((await teams(conn, msg, { exp: Math.floor(Date.now() / 1000) - 3600 })).status).toBe(401);
    const otherTenant = teamsMsg("<at>Clerk</at> hi", {
      conversation: { id: "19:x", conversationType: "channel", tenantId: "other" },
      channelData: { channel: { id: "19:chan@thread.tacv2" }, tenant: { id: "other" } },
    });
    expect(await (await teams(conn, otherTenant)).json()).toEqual({ ignored: "another Microsoft tenant" });
  });

  it("a mention in the mapped channel is answered in its thread; a DM by the default bot", async () => {
    await clearSent();
    llm.script = () => ({ text: "Invoices are due Friday." });
    const msg = teamsMsg("<at>Clerk</at> when are invoices due?");
    expect(await (await teams(conn, msg)).json()).toMatchObject({ status: "started" });
    await worker.drain();
    const q = await sent();
    expect(q.requests.some((r) => r.path === `/bf/token/${MS_TENANT}`)).toBe(true);
    const reply = q.requests.find((r) => r.path.startsWith("/bf/service/"))!;
    expect(reply.path).toBe(
      `/bf/service/v3/conversations/${encodeURIComponent("19:chan@thread.tacv2;messageid=1")}/activities/${msg.id}`,
    );
    expect(reply.auth).toBe("Bearer bf-access-token");
    expect(reply.body).toMatchObject({ type: "message", replyToId: msg.id, text: "Invoices are due Friday." });
    const dm = teamsMsg("hi", {
      conversation: { id: "a:dm-1", conversationType: "personal", tenantId: MS_TENANT },
      channelData: { tenant: { id: MS_TENANT } },
    });
    expect(await (await teams(conn, dm)).json()).toMatchObject({ status: "started" });
    const self = teamsMsg("echo", { from: { id: "28:bot" } });
    expect(await (await teams(conn, self)).json()).toMatchObject({ ignored: expect.any(String) });
  });

  it("in a direct message an approval is an Adaptive Card; strangers' presses don't count", async () => {
    await clearSent();
    llm.script = (body) =>
      toolResults(body).length === 0
        ? {
            toolCalls: [
              { name: "routines.create_trigger", args: { name: "Teams hook", kind: "webhook", instructions: "x" } },
            ],
          }
        : { text: "Done in Teams." };
    await teams(
      conn,
      teamsMsg("add a hook", {
        conversation: { id: "a:dm-2", conversationType: "personal", tenantId: MS_TENANT },
        channelData: { tenant: { id: MS_TENANT } },
      }),
    );
    await worker.drain();
    const card = (await sent()).requests.find((r) => r.body?.attachments)!.body.attachments[0];
    expect(card.contentType).toBe("application/vnd.microsoft.card.adaptive");
    const approvalId = card.content.actions[0].data.approvalId;
    const press = (aad: string) =>
      teams(
        conn,
        teamsMsg("", { value: { iz: "approve", approvalId }, from: { id: `29:${aad}`, name: aad, aadObjectId: aad } }),
      );
    expect(await (await press("aad-stranger")).json()).toMatchObject({ ok: false });
    expect(await (await press("aad-ann")).json()).toMatchObject({ ok: true });
    await worker.drain();
    const texts = (await sent()).requests.filter((r) => r.path.startsWith("/bf/service/")).map((r) => r.body.text);
    expect(texts).toEqual(expect.arrayContaining([expect.stringMatching(/Only an admin/), "Done in Teams."]));
    const rows = await withTenant(app.db, tenantA, (tx) =>
      tx.select().from(chatEvents).where(eq(chatEvents.tenantId, tenantA)),
    );
    expect(rows.filter((r) => r.status === "answered").length).toBeGreaterThanOrEqual(4);
  });
});

describe("Slack Socket Mode on-prem", () => {
  it("the worker keeps the socket open, acknowledges envelopes and hands events to the web app", async () => {
    const obase = onprem.APP_URL as string;
    const outbox = onprem.MAIL_OUTBOX_DIR as string;
    const a = await signIn(obase, outbox, "dana@harbor.example").catch(() => null);
    const me = a ? await a.req("GET", "/api/me") : null;
    let O: Client;
    let tenantO: string;
    if (a && me?.status === 200) {
      O = a;
      tenantO = (await me.json()).tenant.id;
    } else ({ c: O, tenantId: tenantO } = await newTenant(obase, outbox, "dana@harbor.example", "Harbor Legal"));
    const bot = (await O.json("POST", "/api/bots", { name: "Porter", instructions: "Help." }, 201)).bot.id;
    const c = (
      await O.json(
        "POST",
        "/api/chat",
        {
          provider: "slack",
          socketMode: true,
          botToken: "xoxb-test-bot-token",
          signingSecret: "unused-in-socket-mode",
          appToken: "xapp-test-app-token",
          defaultBotId: bot,
          askers: "anyone",
        },
        201,
      )
    ).connection.id;
    const odb = createDb(onprem.DATABASE_URL as string, 2);
    const sockets = new SlackSockets(odb.db, { appUrl: obase, appSecret: onprem.APP_SECRET } as AppConfig, {
      SLACK_API_URL: `${fake}/slack`,
      WEB_INTERNAL_URL: obase,
    });
    try {
      await sockets.sync();
      expect(sockets.connected).toEqual([c]);
      await new Promise((r) => setTimeout(r, 300));
      await fetch(`${fake}/__socket`, {
        method: "POST",
        body: JSON.stringify({
          envelope_id: "env-1",
          type: "events_api",
          payload: JSON.parse(
            mention("hello over the socket", {}, { type: "message", channel_type: "im", channel: "D0SOCK01" }),
          ),
        }),
      });
      let rows: (typeof chatEvents.$inferSelect)[] = [];
      for (let i = 0; i < 50 && !rows.length; i++) {
        await new Promise((r) => setTimeout(r, 100));
        rows = await withTenant(odb.db, tenantO, (tx) =>
          tx.select().from(chatEvents).where(eq(chatEvents.connectionId, c)),
        );
      }
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: "started", text: "hello over the socket", externalChannel: "D0SOCK01" });
      expect((await sent()).acks).toContain("env-1");
      // Turned off: the next sync closes the socket.
      await O.json("PATCH", `/api/chat/${c}`, { enabled: false });
      await sockets.sync();
      expect(sockets.connected).toEqual([]);
    } finally {
      sockets.close();
      await odb.pool.end();
    }
  });
});

describe("GitHub", () => {
  let conn = "";
  const SECRET = "github-webhook-secret-for-tests";
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  let n = 0;
  const deliver = (event: string, payload: unknown, secret = SECRET) => {
    const body = JSON.stringify(payload);
    return fetch(`${base}/api/chat/github/${conn}/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": event,
        "x-github-delivery": `d-${++n}-${Date.now()}`,
        "x-hub-signature-256": githubSignature(secret, body),
      },
      body,
    });
  };
  const comment = (body: string, sender = { id: 4242, login: "ann-gh", type: "User" }) => ({
    action: "created",
    installation: { id: 77 },
    repository: { full_name: "acme/site" },
    sender,
    issue: { number: 7, title: "Footer link is broken", body: "It 404s" },
    comment: { id: 1, body },
  });

  it("an admin connects a GitHub App, adds a repository and links a GitHub account", async () => {
    expect((await A.post("/api/chat", { provider: "github", githubAppId: "123" })).status).toBe(400);
    expect(
      (
        await A.post("/api/chat", {
          provider: "github",
          githubAppId: "123",
          githubSlug: "acme-office-bot",
          privateKey: "not a key",
          webhookSecret: SECRET,
        })
      ).status,
    ).toBe(400);
    const r = await A.json(
      "POST",
      "/api/chat",
      {
        provider: "github",
        githubAppId: "123",
        githubSlug: "acme-office-bot",
        // Pasted into a one-line field, the .pem loses its line breaks; the server puts them back.
        privateKey: pem.replace(/\n/g, ""),
        webhookSecret: SECRET,
        defaultBotId: botId,
      },
      201,
    );
    conn = r.connection.id;
    expect(r.connection.endpoints.webhook).toBe(`${base}/api/chat/github/${conn}/webhook`);
    expect(JSON.stringify(r)).not.toContain("PRIVATE KEY");
    expect((await A.patch(`/api/chat/${conn}`, { askers: "anyone" })).status).toBe(400);
    expect((await A.post(`/api/chat/${conn}/links`, { externalChannel: "not a repo", roomId })).status).toBe(400);
    const l = await A.json(
      "POST",
      `/api/chat/${conn}/links`,
      { externalChannel: "Acme/Site", roomId, settings: { events: ["mention"], replies: "ask" } },
      201,
    );
    expect(l.link).toMatchObject({ externalChannel: "acme/site", settings: { events: ["mention"], replies: "ask" } });
    expect((await A.post(`/api/chat/${conn}/people`, { externalUser: "ann-gh", userId: annId })).status).toBe(400);
    await A.json(
      "POST",
      `/api/chat/${conn}/people`,
      { externalUser: "4242", externalLabel: "@ann-gh", userId: annId },
      201,
    );
    // The bot that answers there got the GitHub tools.
    const bot = await A.json("GET", `/api/bots/${botId}`);
    expect(bot.bot.scopes.github_app).toBe("read_write");
  });

  it("refuses unsigned deliveries; ignores strangers, bots, unmapped repositories and comments without a mention", async () => {
    expect((await deliver("issue_comment", comment("@acme-office-bot hi"), "wrong-secret-wrong")).status).toBe(401);
    expect(await (await deliver("ping", { zen: "hi" })).json()).toMatchObject({ status: "ignored" });
    expect(await (await deliver("issue_comment", comment("thanks all"))).json()).toMatchObject({
      reason: "not a mention",
    });
    const stranger = await deliver(
      "issue_comment",
      comment("@acme-office-bot hi", { id: 9, login: "eve", type: "User" }),
    );
    expect(await stranger.json()).toMatchObject({ status: "refused", reason: "Not linked to an Inferazo member" });
    const bot = await deliver(
      "issue_comment",
      comment("@acme-office-bot hi", { id: 10, login: "acme-office-bot[bot]", type: "Bot" }),
    );
    expect(await bot.json()).toMatchObject({ status: "ignored" });
    const other = await deliver("issue_comment", {
      ...comment("@acme-office-bot hi"),
      repository: { full_name: "acme/other" },
    });
    expect(await other.json()).toMatchObject({ reason: "repository not mapped" });
    // Nothing was ever posted to GitHub for these.
    expect((await sent()).requests.filter((q) => q.path.startsWith("/gh/"))).toEqual([]);
  });

  it("a linked member's mention starts the bot; its reply waits for approval, then posts on the issue", async () => {
    await clearSent();
    llm.script = (body) =>
      toolResults(body).length === 0
        ? {
            toolCalls: [
              {
                name: "github_app.reply",
                args: { repo: "acme/site", number: 7, body: "The footer link points to /old-pricing; fixing it." },
              },
            ],
          }
        : { text: "Replied on the issue." };
    const r = await deliver("issue_comment", comment("@acme-office-bot why is the footer link broken?"));
    expect(await r.json()).toMatchObject({ status: "started" });
    await worker.drain();
    expect(JSON.stringify(llm.requests.at(-1)!.body.messages)).toContain("acme/site#7");
    // Waiting for a person: nothing on GitHub yet, nothing posted as a chat answer either.
    expect((await sent()).requests.filter((q) => q.path.endsWith("/comments"))).toEqual([]);
    const wait = (await A.json("GET", "/api/bots/approvals")).approvals.find((a: any) => a.tool === "github_app.reply");
    expect(wait).toBeTruthy();
    await A.json("POST", `/api/bots/approvals/${wait.id}`, { decision: "approve" });
    await worker.drain();
    const posted = (await sent()).requests.find((q) => q.path === "/gh/repos/acme/site/issues/7/comments")!;
    expect(posted.auth).toBe("token ghs_fake_installation");
    expect(posted.body).toEqual({ body: "The footer link points to /old-pricing; fixing it." });
    expect((await sent()).requests.filter((q) => q.path.endsWith("/comments")).length).toBe(1);
  });

  it("a repository set to post without asking lets the reply through; another repository is refused", async () => {
    const page = await A.json("GET", "/api/chat");
    const link = page.links.find((l: any) => l.connectionId === conn);
    await A.json("PATCH", `/api/chat/${conn}/links/${link.id}`, { settings: { events: ["mention"], replies: "post" } });
    await clearSent();
    llm.script = (body) =>
      toolResults(body).length === 0
        ? {
            toolCalls: [
              { name: "github_app.reply", args: { repo: "acme/other", number: 1, body: "x" } },
              { name: "github_app.reply", args: { repo: "acme/site", number: 7, body: "Fixed in #8." } },
            ],
          }
        : { text: "Done." };
    await deliver("issue_comment", comment("@acme-office-bot status?"));
    await worker.drain();
    const posts = (await sent()).requests.filter((q) => q.path.endsWith("/comments"));
    expect(posts.map((p) => p.path)).toEqual(["/gh/repos/acme/site/issues/7/comments"]);
    expect(JSON.stringify(llm.requests.at(-1)!.body.messages)).toContain("not a repository this workspace");
  });
});
