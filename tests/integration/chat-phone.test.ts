import { createHmac } from "node:crypto";
import type http from "node:http";
import { BotBroker, BotWorker, httpChatSender, InProcessSandbox, RoutinesGateway, StubGateway } from "@inferazo/bots";
import { type AppConfig, loadConfig } from "@inferazo/core";
import { chatEvents, createDb, type Db, PgSpendMeter, withTenant } from "@inferazo/db";
import { installKey } from "@inferazo/gateway";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { TelegramPollers } from "../../apps/worker/src/chat";
import { type FakeAgentLlm, startFakeAgentLlm, toolResults } from "./fake-agent-llm";
import { type Client, newTenant, signIn } from "./helpers";

/**
 * WhatsApp Business (Cloud API) and Telegram end to end against stand-ins (fake-chat.ts): the webhook signature and
 * secret-token checks, Meta's verify handshake, the default bot answering, approval buttons only approvers can press,
 * WhatsApp's 24-hour window (template only after it), loops, per-person rate limits, and Telegram long polling
 * through the worker on-prem. No real accounts or messages.
 */
const saas = inject("saas");
const onprem = inject("onprem");
const fake = inject("chat");
const base = saas.APP_URL as string;

let A: Client;
let tenantA = "";
let llm: FakeAgentLlm;
let app: { db: Db; pool: import("pg").Pool };
let server: http.Server;
let worker: BotWorker;
let botId = "";

const TG_TOKEN = "123456789:telegram-test-token-0123456789abcdef";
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
  (await (await fetch(`${fake}/__requests`)).json()) as { requests: { path: string; auth: string; body: any }[] };
const clearSent = () => fetch(`${fake}/__requests`, { method: "DELETE" });

beforeAll(async () => {
  ({ c: A, tenantId: tenantA } = await newTenant(
    base,
    saas.MAIL_OUTBOX_DIR as string,
    "wes@phone-a.example",
    "Phone A",
  ));
  llm = await startFakeAgentLlm();
  app = createDb(saas.DATABASE_URL as string, 4);
  const broker = new BotBroker({
    db: app.db,
    config: cfg(),
    gateway: new RoutinesGateway(app.db, new StubGateway(), "saas"),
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
      whatsappApi: `${fake}/wa`,
      telegramApi: `${fake}/tg`,
    }),
  });
  botId = (await A.json("POST", "/api/bots", { name: "Desk", instructions: "Help the team." }, 201)).bot.id;
});

afterAll(async () => {
  server?.close();
  await llm?.close();
  await app?.pool.end();
});

const approvalScript = () => {
  llm.script = (body) =>
    toolResults(body).length === 0
      ? {
          toolCalls: [
            {
              name: "routines.create_trigger",
              args: { name: `Hook ${Date.now()}`, kind: "webhook", instructions: "Tell the room." },
            },
          ],
        }
      : { text: "The trigger is set up." };
};

describe("WhatsApp Business", () => {
  const APP_SECRET = "meta-app-secret-for-tests";
  const PHONE_ID = "1098765432101";
  let conn = "";
  let n = 0;
  const post = (body: unknown, secret = APP_SECRET) => {
    const raw = JSON.stringify(body);
    return fetch(`${base}/api/chat/whatsapp/${conn}/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`,
      },
      body: raw,
    });
  };
  const envelope = (from: string, message: Record<string, unknown>, phoneId = PHONE_ID) => ({
    object: "whatsapp_business_account",
    entry: [
      {
        id: "WABA1",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { display_phone_number: "15550001111", phone_number_id: phoneId },
              contacts: [{ wa_id: from, profile: { name: "Grace Client" } }],
              messages: [
                {
                  from,
                  id: `wamid.in${++n}${Date.now()}`,
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  ...message,
                },
              ],
            },
          },
        ],
      },
    ],
  });
  const text = (from: string, body: string) => envelope(from, { type: "text", text: { body } });

  it("an admin connects a WhatsApp number; secrets never come back; Meta's verify handshake needs the token", async () => {
    expect(
      (await A.req("POST", "/api/chat", { provider: "whatsapp", phoneNumberId: PHONE_ID, accessToken: "x" })).status,
    ).toBe(400);
    const r = await A.json(
      "POST",
      "/api/chat",
      {
        provider: "whatsapp",
        phoneNumberId: PHONE_ID,
        accessToken: "wa-test-token",
        appSecret: APP_SECRET,
        verifyToken: "my-verify-token",
        approvers: "254700000001",
        defaultBotId: botId,
      },
      201,
    );
    conn = r.connection.id;
    expect(r.connection.endpoints.webhook).toMatch(new RegExp(`/api/chat/whatsapp/${conn}/webhook$`));
    expect(JSON.stringify(await A.json("GET", "/api/chat"))).not.toMatch(/wa-test-token|meta-app-secret|my-verify/);
    const v = (tok: string) =>
      fetch(`${base}/api/chat/whatsapp/${conn}/webhook?hub.mode=subscribe&hub.verify_token=${tok}&hub.challenge=12345`);
    const ok = await v("my-verify-token");
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("12345");
    expect((await v("wrong")).status).toBe(403);
  });

  it("refuses unsigned or wrongly signed deliveries", async () => {
    const body = text("254700000009", "hello");
    expect((await post(body, "another-secret")).status).toBe(401);
    expect(
      (
        await fetch(`${base}/api/chat/whatsapp/${conn}/webhook`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      ).status,
    ).toBe(401);
  });

  it("a message is answered by the default bot; the same delivery twice starts one run", async () => {
    await clearSent();
    llm.script = () => ({ text: "Your invoice is due Friday." });
    const body = text("254700000002", "when is my invoice due?");
    const r = await (await post(body)).json();
    expect(r.results[0].status).toBe("started");
    expect((await (await post(body)).json()).results[0].status).toBe("duplicate");
    await worker.drain();
    const out = (await sent()).requests.filter((q) => q.path === `/wa/${PHONE_ID}/messages`);
    expect(out).toHaveLength(1);
    expect(out[0]!.auth).toBe("Bearer wa-test-token");
    expect(out[0]!.body).toMatchObject({
      to: "254700000002",
      type: "text",
      text: { body: "Your invoice is due Friday." },
    });
  });

  it("delivery receipts, media, another number and old messages start nothing", async () => {
    const before = (await A.json("GET", "/api/chat")).events.length;
    const statuses = {
      object: "whatsapp_business_account",
      entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: PHONE_ID }, statuses: [{}] } }] }],
    };
    await post(statuses);
    const img = await (await post(envelope("254700000002", { type: "image", image: { id: "1" } }))).json();
    expect(img.results[0].ignored).toMatch(/not a text/);
    const other = await (await post(envelope("254700000002", { type: "text", text: { body: "hi" } }, "999999"))).json();
    expect(other.results[0].ignored).toMatch(/another phone number/);
    const old = await (
      await post(envelope("254700000002", { type: "text", text: { body: "old" }, timestamp: "1600000000" }))
    ).json();
    expect(old.results[0].ignored).toMatch(/too old/);
    expect((await A.json("GET", "/api/chat")).events.length).toBe(before);
  });

  it("an approval is two reply buttons; only listed approvers' presses count", async () => {
    await clearSent();
    approvalScript();
    await post(text("254700000001", "set up a deploy hook"));
    await worker.drain();
    const card = (await sent()).requests.find((q) => q.path === `/wa/${PHONE_ID}/messages`)!;
    expect(card.body.type).toBe("interactive");
    const ids = card.body.interactive.action.buttons.map((b: any) => b.reply.id);
    expect(ids[0]).toMatch(/^iz:approve:/);
    const press = (from: string, id: string) =>
      post(
        envelope(from, {
          type: "interactive",
          interactive: { type: "button_reply", button_reply: { id, title: "x" } },
        }),
      );
    const no = await (await press("254700000002", ids[0])).json();
    expect(no.results[0]).toMatchObject({ ok: false, message: expect.stringMatching(/Only an admin/) });
    const yes = await (await press("254700000001", ids[0])).json();
    expect(yes.results[0]).toMatchObject({ ok: true });
    await worker.drain();
    const last = (await sent()).requests.filter((q) => q.path === `/wa/${PHONE_ID}/messages`).at(-1)!;
    expect(last.body.text.body).toBe("The trigger is set up.");
  });

  it("outside the 24-hour window only the template is sent; without one the answer is held back and says why", async () => {
    await clearSent();
    llm.script = () => ({ text: "Late answer." });
    const r = await (await post(text("254700000003", "a slow question"))).json();
    const runId = r.results[0].runId;
    // The person's message was more than a day ago.
    await withTenant(app.db, tenantA, (tx) =>
      tx
        .update(chatEvents)
        .set({ createdAt: sql`now() - interval '25 hours'` })
        .where(eq(chatEvents.externalUser, "254700000003")),
    );
    await worker.drain();
    expect((await sent()).requests.filter((q) => q.path === `/wa/${PHONE_ID}/messages`)).toHaveLength(0);
    const ev = (await A.json("GET", "/api/chat")).events.find((e: any) => e.runId === runId);
    expect(ev.reason).toMatch(/24-hour window/);
    // With a template set, the next late answer goes out as that template.
    await A.json("PATCH", `/api/chat/${conn}`, { templateName: "answer_ready", templateLang: "en_GB" });
    const r2 = await (await post(text("254700000004", "another slow question"))).json();
    await withTenant(app.db, tenantA, (tx) =>
      tx
        .update(chatEvents)
        .set({ createdAt: sql`now() - interval '25 hours'` })
        .where(eq(chatEvents.externalUser, "254700000004")),
    );
    expect(r2.results[0].status).toBe("started");
    await worker.drain();
    const t = (await sent()).requests.filter((q) => q.path === `/wa/${PHONE_ID}/messages`).at(-1)!;
    expect(t.body).toMatchObject({
      type: "template",
      template: { name: "answer_ready", language: { code: "en_GB" } },
    });
    expect(t.body.template.components[0].parameters[0].text).toBe("Late answer.");
  });

  it("one person can't flood the workspace (per-person hourly limit)", async () => {
    llm.script = () => ({ text: "ok" });
    let last: any = null;
    for (let i = 0; i < 21; i++) last = await (await post(text("254700000005", `q${i}`))).json();
    expect(last.results[0]).toMatchObject({ status: "refused", reason: expect.stringMatching(/this person/) });
    await worker.drain();
  });
});

describe("Telegram", () => {
  let conn = "";
  let secret = "";
  let n = 0;
  const update = (over: Record<string, unknown>) => ({ update_id: ++n, ...over });
  const msg = (text: string, chat: Record<string, unknown> = { id: 5551, type: "private" }, from = 777001) => ({
    message: {
      message_id: ++n * 10,
      date: Math.floor(Date.now() / 1000),
      from: { id: from, is_bot: false, first_name: "Tom" },
      chat,
      text,
    },
  });
  const post = (body: unknown, tok = secret) =>
    fetch(`${base}/api/chat/telegram/${conn}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": tok },
      body: JSON.stringify(body),
    });

  it("an admin connects a bot: the webhook is registered with a secret token and the bot's name learnt", async () => {
    expect((await A.req("POST", "/api/chat", { provider: "telegram", botToken: "not-a-token" })).status).toBe(400);
    const r = await A.json(
      "POST",
      "/api/chat",
      { provider: "telegram", botToken: TG_TOKEN, approvers: "777001", defaultBotId: botId },
      201,
    );
    conn = r.connection.id;
    expect(r.setupError).toBeUndefined();
    const hook = (await (await fetch(`${fake}/__tg_updates`)).json()).webhook;
    expect(hook.url).toBe(`${base}/api/chat/telegram/${conn}/webhook`);
    expect(hook.secret_token).toMatch(/^[\w-]{40,}$/);
    secret = hook.secret_token;
    const page = await A.json("GET", "/api/chat");
    expect(page.connections.find((c: any) => c.id === conn).config.botUsername).toBe("kiln_clerk_bot");
    expect(JSON.stringify(page)).not.toContain(secret);
    expect(JSON.stringify(page)).not.toContain("telegram-test-token");
    expect((await A.req("POST", "/api/chat", { provider: "telegram", botToken: TG_TOKEN, polling: true })).status).toBe(
      400,
    );
  });

  it("refuses calls without the secret token", async () => {
    expect((await post(update(msg("hi")), "wrong")).status).toBe(401);
    expect((await post(update(msg("hi")), "")).status).toBe(401);
  });

  it("a private message is answered in reply; bots and unmentioned group chatter are left alone", async () => {
    await clearSent();
    llm.script = () => ({ text: "Hello Tom." });
    expect((await (await post(update(msg("/start hello")))).json()).status).toBe("started");
    await worker.drain();
    const out = (await sent()).requests.filter((q) => q.path === "/tg/sendMessage");
    expect(out.at(-1)!.body).toMatchObject({ chat_id: "5551", text: "Hello Tom." });
    const bot = update(msg("hi"));
    (bot as any).message.from.is_bot = true;
    expect((await (await post(bot)).json()).ignored).toMatch(/not a person/);
    const group = { id: -100123, type: "supergroup", title: "Ops" };
    expect((await (await post(update(msg("just chatting", group)))).json()).ignored).toMatch(/not a mention/);
    // Mentioned in a group that is not mapped: refused with words.
    expect((await (await post(update(msg("@kiln_clerk_bot status?", group)))).json()).status).toBe("refused");
  });

  it("an approval is an inline keyboard; only listed approvers' presses count", async () => {
    await clearSent();
    approvalScript();
    await post(update(msg("set up a deploy hook")));
    await worker.drain();
    const card = (await sent()).requests.find((q) => q.path === "/tg/sendMessage")!;
    const [approve] = card.body.reply_markup.inline_keyboard[0];
    expect(approve.callback_data).toMatch(/^iz:a:[0-9a-f-]{36}$/);
    const press = (from: number) =>
      post(
        update({
          callback_query: {
            id: `cb${n}`,
            from: { id: from, is_bot: false, first_name: "X" },
            data: approve.callback_data,
            message: { message_id: 1, chat: { id: 5551, type: "private" } },
          },
        }),
      );
    expect(await (await press(999)).json()).toMatchObject({ ok: false });
    expect(await (await press(777001)).json()).toMatchObject({ ok: true });
    const answers = (await sent()).requests.filter((q) => q.path === "/tg/answerCallbackQuery");
    expect(answers[0]!.body.text).toMatch(/Only an admin/);
    await worker.drain();
    const last = (await sent()).requests.filter((q) => q.path === "/tg/sendMessage").at(-1)!;
    expect(last.body.text).toBe("The trigger is set up.");
  });
});

describe("Telegram long polling on-prem", () => {
  it("the worker reads getUpdates and hands updates to the web app; no webhook is set", async () => {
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
    const bot = (await O.json("POST", "/api/bots", { name: "Runner", instructions: "Help." }, 201)).bot.id;
    const c = (
      await O.json(
        "POST",
        "/api/chat",
        { provider: "telegram", botToken: TG_TOKEN, polling: true, defaultBotId: bot },
        201,
      )
    ).connection.id;
    expect((await (await fetch(`${fake}/__tg_updates`)).json()).webhook).toBeNull();
    await fetch(`${fake}/__tg_updates`, {
      method: "POST",
      body: JSON.stringify({
        updates: [
          {
            update_id: 900001,
            message: {
              message_id: 42,
              date: Math.floor(Date.now() / 1000),
              from: { id: 880001, is_bot: false, first_name: "Pat" },
              chat: { id: 880001, type: "private" },
              text: "hello by polling",
            },
          },
        ],
      }),
    });
    const odb = createDb(onprem.DATABASE_URL as string, 2);
    const pollers = new TelegramPollers(
      odb.db,
      { appUrl: obase, appSecret: onprem.APP_SECRET } as AppConfig,
      { TELEGRAM_API_URL: `${fake}/tg`, WEB_INTERNAL_URL: obase },
      fetch,
      1,
    );
    try {
      await pollers.sync();
      expect(pollers.polling).toEqual([c]);
      let rows: (typeof chatEvents.$inferSelect)[] = [];
      for (let i = 0; i < 80 && !rows.length; i++) {
        await new Promise((r) => setTimeout(r, 100));
        rows = await withTenant(odb.db, tenantO, (tx) =>
          tx.select().from(chatEvents).where(eq(chatEvents.connectionId, c)),
        );
      }
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: "started", text: "hello by polling", externalUser: "880001" });
      await O.json("PATCH", `/api/chat/${c}`, { enabled: false });
      await pollers.sync();
      expect(pollers.polling).toEqual([]);
    } finally {
      await pollers.close();
      await odb.pool.end();
    }
  });
});
