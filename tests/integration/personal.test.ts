import type http from "node:http";
import { BotBroker, BotWorker, InProcessSandbox, RoutinesGateway, StubGateway } from "@inferazo/bots";
import { loadConfig } from "@inferazo/core";
import { botRuns, createDb, type Db, PgSpendMeter, withTenant } from "@inferazo/db";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { type FakeAgentLlm, startFakeAgentLlm } from "./fake-agent-llm";
import { type Client, newTenant, signIn } from "./helpers";

/**
 * The small personal items over HTTP (saas, two tenants): preferences, the Get started checklist, lettered quick
 * replies, replies in a thread, marking unread, Needs attention and search. Each is scoped to the person and to what
 * they may open.
 */
const env = inject("saas");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;

let A: Client;
let B: Client;
let sam: Client;
let kim: Client;
let tenantA = "";
let samId = "";
let llm: FakeAgentLlm;
let app: { db: Db; pool: import("pg").Pool };
let server: http.Server;
let worker: BotWorker;
let botId = "";
let secretBotId = "";

beforeAll(async () => {
  ({ c: A, tenantId: tenantA } = await newTenant(base, outbox, "ann@me-a.example", "Me A"));
  ({ c: B } = await newTenant(base, outbox, "bob@me-b.example", "Me B"));
  llm = await startFakeAgentLlm();
  app = createDb(env.DATABASE_URL as string, 4);
  const broker = new BotBroker({
    db: app.db,
    config: {
      ...loadConfig(),
      mode: "saas" as const,
      openrouter: {
        apiKey: "test-key-not-real",
        baseUrl: `${llm.url}/api/v1`,
        defaultModel: "qwen/qwen4-35b-a3b",
        altModel: "google/gemma-4-26b-a4b-it",
      },
    } as any,
    gateway: new RoutinesGateway(app.db, new StubGateway()),
    meter: new PgSpendMeter(app.db),
  });
  server = await broker.listen(0, "127.0.0.1");
  worker = new BotWorker({
    db: app.db,
    broker,
    sandbox: new InProcessSandbox(),
    brokerUrlForSandbox: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
  });
});

afterAll(async () => {
  server?.close();
  await llm?.close();
  await app?.pool.end();
});

const join = async (email: string) => {
  await A.json("POST", "/api/admin/invitations", { email, role: "member" }, 201);
  const c = await signIn(base, outbox, email);
  const { invitations } = await A.json("GET", "/api/admin/members");
  await c.json("POST", "/api/invitations/accept", { id: invitations.find((i: any) => i.email === email).id });
  return c;
};

describe("get started", () => {
  it("a new workspace sees the checklist; steps tick from what exists; dismissing is saved per person", async () => {
    const g = await A.json("GET", "/api/me/get-started");
    expect(g.steps.map((s: any) => [s.key, s.done])).toEqual([
      ["model", true], // Inferazo Cloud comes with models
      ["document", false],
      ["bot", false],
      ["invite", false],
      ["routine", false],
    ]);
    expect(g).toMatchObject({ done: 1, total: 5, show: true, dismissed: false });

    botId = (await A.json("POST", "/api/bots", { name: "Rates Bot", instructions: "Answer about our rates." }, 201)).bot
      .id;
    sam = await join("sam@me-a.example");
    kim = await join("kim@me-a.example");
    samId = (await sam.json("GET", "/api/me")).user.id;
    const g2 = await A.json("GET", "/api/me/get-started");
    expect(g2.steps.filter((s: any) => s.done).map((s: any) => s.key)).toEqual(["model", "bot", "invite"]);

    await A.json("PATCH", "/api/me/prefs", { getStartedDismissed: true });
    expect(await A.json("GET", "/api/me/get-started")).toMatchObject({ show: false, dismissed: true, done: 3 });
    // Sam's is his own.
    expect(await sam.json("GET", "/api/me/get-started")).toMatchObject({ show: true, dismissed: false });
  });
});

describe("personal preferences", () => {
  it("each person has their own, per workspace; bad values are refused", async () => {
    expect((await sam.json("GET", "/api/me/prefs")).prefs).toEqual({});
    const saved = await sam.json("PATCH", "/api/me/prefs", {
      theme: "light",
      density: "compact",
      defaultBotId: botId,
      notify: { mentions: false },
    });
    expect(saved.prefs).toMatchObject({
      theme: "light",
      density: "compact",
      defaultBotId: botId,
      notify: { mentions: false },
    });
    // A later change keeps the rest.
    expect((await sam.json("PATCH", "/api/me/prefs", { notify: { approvals: false } })).prefs).toMatchObject({
      theme: "light",
      notify: { mentions: false, approvals: false },
    });
    expect((await kim.json("GET", "/api/me/prefs")).prefs).toEqual({});
    expect((await B.json("GET", "/api/me/prefs")).prefs).toEqual({});
    expect((await sam.req("PATCH", "/api/me/prefs", { theme: "pink" })).status).toBe(400);
    expect((await sam.req("PATCH", "/api/me/prefs", { defaultBotId: "no-such-bot" })).status).toBe(400);
    // The Bots tab opens on the default bot.
    const r = await sam.req("GET", "/ask/bots");
    expect(r.url + (r.headers.get("location") ?? "")).toContain(`/ask/bots/dm/${botId}`);
  });

  it("a bot not shared with me can't be my default", async () => {
    secretBotId = (
      await A.json(
        "POST",
        "/api/bots",
        { name: "Payroll Bot", instructions: "Answer payroll questions.", access: { mode: "selected", userIds: [] } },
        201,
      )
    ).bot.id;
    expect((await sam.req("PATCH", "/api/me/prefs", { defaultBotId: secretBotId })).status).toBe(400);
  });
});

describe("quick replies, threads, unread", () => {
  let rootId = "";
  it("bots are told how to offer lettered choices, and the reply keeps the block for the buttons", async () => {
    llm.script = () => ({ text: "Which rate do you mean?\n\n<choices>\nA. Day rate\nB. Hourly rate\n</choices>" });
    const r = await sam.json("POST", "/api/bots/rooms/general/messages", { body: "@Rates Bot what is the rate?" }, 201);
    rootId = r.message.id;
    await worker.drain();
    expect(JSON.stringify(llm.requests.at(-1)!.body.messages[0])).toContain("<choices>");
    const msgs = (await sam.json("GET", "/api/bots/rooms/general/messages")).messages;
    expect(msgs.at(-1).body).toContain("<choices>\nA. Day rate\nB. Hourly rate\n</choices>");
  });

  it("a reply in a thread carries the thread's first message, and the bot answers in the same thread", async () => {
    llm.script = () => ({ text: "The day rate is 120." });
    const r = await sam.json(
      "POST",
      "/api/bots/rooms/general/messages",
      { body: "@Rates Bot A. Day rate", replyTo: rootId },
      201,
    );
    expect(r.message.replyTo).toBe(rootId);
    await worker.drain();
    const msgs = (await sam.json("GET", "/api/bots/rooms/general/messages")).messages;
    const answer = msgs.at(-1);
    expect(answer).toMatchObject({ authorType: "bot", replyTo: rootId, body: "The day rate is 120." });
    // A reply to a reply joins the same thread.
    const again = await kim.json(
      "POST",
      "/api/bots/rooms/general/messages",
      { body: "Thanks @sam, noted the cedar invoice.", replyTo: answer.id },
      201,
    );
    expect(again.message.replyTo).toBe(rootId);
    expect((await kim.req("POST", "/api/bots/rooms/general/messages", { body: "x", replyTo: "nope" })).status).toBe(
      400,
    );
  });

  it("select-to-reply: the quoted words are kept on the message, linked to it, and the bot reads them", async () => {
    llm.script = () => ({ text: "Yes, 120 a day." });
    const msgs0 = (await sam.json("GET", "/api/bots/rooms/general/messages")).messages;
    const src = msgs0.findLast((m: any) => m.body === "The day rate is 120.");
    const r = await sam.json(
      "POST",
      "/api/bots/rooms/general/messages",
      { body: "@Rates Bot is that per person?", quote: { messageId: src.id, text: "day rate is 120" } },
      201,
    );
    expect(r.message.attachments).toEqual([
      { type: "quote", messageId: src.id, text: "day rate is 120", author: src.authorName },
    ]);
    await worker.drain();
    const asked = JSON.stringify(llm.requests.at(-1)!.body.messages);
    expect(asked).toContain("They are replying to this part of");
    expect(asked).toContain("<<<QUOTE\\nday rate is 120\\nQUOTE>>>");
    const shown = (await sam.json("GET", "/api/bots/rooms/general/messages")).messages.find(
      (m: any) => m.id === r.message.id,
    );
    expect(shown.attachments[0]).toMatchObject({ type: "quote", messageId: src.id });
    // a message from elsewhere, or too long a quote, is refused
    expect(
      (
        await sam.req("POST", "/api/bots/rooms/general/messages", {
          body: "x",
          quote: { messageId: "nope", text: "a" },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await sam.req("POST", "/api/bots/rooms/general/messages", {
          body: "x",
          quote: { messageId: src.id, text: "a".repeat(1200) },
        })
      ).status,
    ).toBe(400);
  });

  it("mark unread: saved for me only, shown with the room's messages, refused for messages I can't open", async () => {
    expect((await sam.json("POST", "/api/me/unread", { messageId: rootId, unread: true })).unread).toEqual([rootId]);
    expect((await sam.json("GET", "/api/bots/rooms/general/messages")).unread).toEqual([rootId]);
    expect((await kim.json("GET", "/api/bots/rooms/general/messages")).unread).toEqual([]);
    expect((await B.req("POST", "/api/me/unread", { messageId: rootId, unread: true })).status).toBe(404);
    // Kim's own conversation with the bot is not Sam's to mark.
    llm.script = () => ({ text: "Kim's private walnut answer." });
    const slug = (await kim.json("GET", `/api/bots/${botId}/dm`)).room.slug;
    const mine = await kim.json("POST", `/api/bots/rooms/${slug}/messages`, { body: "A private walnut question" }, 201);
    await worker.drain();
    expect((await sam.req("POST", "/api/me/unread", { messageId: mine.message.id, unread: true })).status).toBe(404);
  });

  it("reactions: mine only, shown with the room's messages, one of six, refused on messages I can't open", async () => {
    expect((await sam.json("POST", "/api/me/reactions", { messageId: rootId, emoji: "🎉" })).reactions).toEqual({
      [rootId]: "🎉",
    });
    expect((await sam.json("GET", "/api/bots/rooms/general/messages")).reactions).toEqual({ [rootId]: "🎉" });
    expect((await kim.json("GET", "/api/bots/rooms/general/messages")).reactions ?? {}).toEqual({});
    expect((await sam.req("POST", "/api/me/reactions", { messageId: rootId, emoji: "🦄" })).status).toBe(400);
    expect((await B.req("POST", "/api/me/reactions", { messageId: rootId, emoji: "👍" })).status).toBe(404);
    const slug = (await kim.json("GET", `/api/bots/${botId}/dm`)).room.slug;
    const kims = (await kim.json("GET", `/api/bots/rooms/${slug}/messages`)).messages;
    expect((await sam.req("POST", "/api/me/reactions", { messageId: kims[0].id, emoji: "👍" })).status).toBe(404);
    // null takes it away.
    expect((await sam.json("POST", "/api/me/reactions", { messageId: rootId, emoji: null })).reactions).toEqual({});
  });
});

describe("needs attention", () => {
  it("lists mentions of me, my failed runs and what I marked unread; the count matches; clearing empties it", async () => {
    await withTenant(app.db, tenantA, (tx) =>
      tx.insert(botRuns).values({
        id: crypto.randomUUID(),
        tenantId: tenantA,
        botId,
        trigger: "manual",
        input: "x",
        status: "failed",
        error: "Model server unreachable",
        createdBy: samId,
        finishedAt: new Date(),
      }),
    );
    const a = await sam.json("GET", "/api/attention");
    expect(a.items.map((i: any) => i.kind).sort()).toEqual(["failed_run", "mention", "unread"]);
    expect(a.items.find((i: any) => i.kind === "mention")).toMatchObject({
      title: expect.stringContaining("mentioned you in"),
      href: expect.stringContaining("/ask/bots/room/general?m="),
    });
    expect(a.items.find((i: any) => i.kind === "failed_run").detail).toBe("Model server unreachable");
    expect((await sam.json("GET", "/api/attention?count=1")).count).toBe(3);
    // Kim was not mentioned and has no failed runs; another workspace sees nothing.
    expect((await kim.json("GET", "/api/attention")).items).toEqual([]);
    expect((await B.json("GET", "/api/attention")).items).toEqual([]);
    expect((await sam.json("POST", "/api/attention")).items).toEqual([]);
    expect((await sam.json("GET", "/api/attention?count=1")).count).toBe(0);
  });
});

describe("search", () => {
  it("finds bots and messages by word or word start, only where I may look", async () => {
    const s = await sam.json("GET", "/api/search?q=rates");
    expect(s.bots.map((b: any) => b.name)).toEqual(["Rates Bot"]);
    const cedar = await sam.json("GET", "/api/search?q=ceda invoi");
    expect(cedar.messages).toHaveLength(1);
    expect(cedar.messages[0]).toMatchObject({
      room: "#general",
      snippet: expect.stringContaining("⟦cedar⟧"),
      href: expect.stringContaining("/ask/bots/room/general?m="),
    });
    // Kim's private conversation: she finds it, Sam and the owner don't, nor does another workspace.
    expect((await kim.json("GET", "/api/search?q=walnut")).messages.length).toBeGreaterThan(0);
    expect((await sam.json("GET", "/api/search?q=walnut")).messages).toEqual([]);
    expect((await A.json("GET", "/api/search?q=walnut")).messages).toEqual([]);
    expect(await B.json("GET", "/api/search?q=cedar")).toEqual({ bots: [], messages: [], items: [] });
    // A bot not shared with me is not found; its admin finds it.
    expect((await sam.json("GET", "/api/search?q=payroll")).bots).toEqual([]);
    expect((await A.json("GET", "/api/search?q=payroll")).bots.map((b: any) => b.name)).toEqual(["Payroll Bot"]);
    // Too short or only punctuation: nothing, and no error.
    expect(await sam.json("GET", "/api/search?q=%26%7C!")).toEqual({ bots: [], messages: [], items: [] });
  });

  it("finds task cards, contacts and docs by name; private docs only for their writer (and admins)", async () => {
    const { task } = await sam.json("POST", "/api/tasks", { title: "QA test card", notes: "Check the page." }, 201);
    const { contact } = await sam.json(
      "POST",
      "/api/contacts",
      { name: "Quinn Tester", email: "quinn@qa-test.example" },
      201,
    );
    const { doc } = await sam.json("POST", "/api/library/docs", { title: "QA test notes", body: "Private." }, 201);
    const s = await sam.json("GET", "/api/search?q=QA test");
    const titles = s.items.map((i: any) => [i.type, i.title]);
    expect(titles).toContainEqual(["task", "QA test card"]);
    expect(titles).toContainEqual(["contact", "Quinn Tester"]); // matched on the email address
    expect(titles).toContainEqual(["doc", "QA test notes"]);
    expect(s.items.find((i: any) => i.type === "task").href).toBe(`/tasks?card=${encodeURIComponent(task.id)}`);
    expect(s.items.find((i: any) => i.type === "contact").href).toBe(`/contacts?id=${encodeURIComponent(contact.id)}`);
    expect(s.items.find((i: any) => i.type === "doc").href).toBe(`/ask/library/docs/${encodeURIComponent(doc.id)}`);
    // Every word must appear: "QA nothing" finds none of them.
    expect((await sam.json("GET", "/api/search?q=QA nothing")).items).toEqual([]);
    // Kim (a member) sees the card and the contact, not Sam's private doc; the admin sees the doc; B sees nothing.
    const kimTypes = (await kim.json("GET", "/api/search?q=QA test")).items.map((i: any) => i.type).sort();
    expect(kimTypes).toEqual(["contact", "task"]);
    expect((await A.json("GET", "/api/search?q=QA test")).items.map((i: any) => i.type)).toContain("doc");
    expect((await B.json("GET", "/api/search?q=QA test")).items).toEqual([]);
  });
});

describe("first paint", () => {
  it("Ask's sidebar, composer controls and the Get started card come with the page's HTML", async () => {
    // Before 18 Dec 2026 they were fetched by the browser after hydration (/api/me, /api/models, /api/spaces,
    // /api/me/get-started) and appeared seconds later, moving the page. Now the server draws them.
    const models = (await sam.json("GET", "/api/models?use=ask")).options;
    const r = await sam.get("/ask");
    expect(r.status).toBe(200);
    const html = await r.text();
    // Since the Grok Bot layout (18 Dec 2026) Ask has its own sidebar (the space switcher is in its account menu),
    // the mode choices sit behind the composer's "+" and the model is a short chip in the composer.
    expect(html).toContain('class="arail');
    expect(html).not.toContain('class="asktabs"');
    expect(html).toContain('aria-label="Add and options"');
    expect(html.includes('aria-label="Model: Default"')).toBe(models.length > 1);
    // Sam has not dismissed Get started.
    expect(html).toContain('aria-label="Get started"');
    // Ask → Code draws too (it once loaded pi-ai, whose dynamic import logged "too dynamic" errors on the server).
    const code = await sam.get("/ask/code");
    expect(code.status).toBe(200);
    expect(await code.text()).toContain('class="arail');
  });
});
