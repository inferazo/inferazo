import type http from "node:http";
import { BotBroker, BotWorker, InProcessSandbox, RoutinesGateway, StubGateway } from "@inferazo/bots";
import { loadConfig } from "@inferazo/core";
import {
  botRuns,
  createDb,
  type Db,
  PgSpendMeter,
  scimGroupMembers,
  scimGroups,
  scimUsers,
  withTenant,
} from "@inferazo/db";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { type FakeAgentLlm, startFakeAgentLlm } from "./fake-agent-llm";
import { type Client, newTenant, signIn } from "./helpers";

/**
 * Bot sharing over HTTP (saas, two tenants): who may use a bot (everyone, or selected people and SCIM groups; admins
 * always), enforced by the API and by the bot_run_access trigger; one shared conversation or one each; the thinking
 * level in the model request; and "how other bots see it" in the other bots' instructions.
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
let kimId = "";
let llm: FakeAgentLlm;
let app: { db: Db; pool: import("pg").Pool };
let server: http.Server;
let worker: BotWorker;
let botId = "";
let otherId = "";

beforeAll(async () => {
  ({ c: A, tenantId: tenantA } = await newTenant(base, outbox, "ann@share-a.example", "Share A"));
  ({ c: B } = await newTenant(base, outbox, "bob@share-b.example", "Share B"));
  for (const email of ["sam@share-a.example", "kim@share-a.example"])
    await A.json("POST", "/api/admin/invitations", { email, role: "member" }, 201);
  sam = await signIn(base, outbox, "sam@share-a.example");
  kim = await signIn(base, outbox, "kim@share-a.example");
  const { invitations } = await A.json("GET", "/api/admin/members");
  for (const [c, email] of [
    [sam, "sam@share-a.example"],
    [kim, "kim@share-a.example"],
  ] as const)
    await c.json("POST", "/api/invitations/accept", { id: invitations.find((i: any) => i.email === email).id });
  samId = (await sam.json("GET", "/api/me")).user.id;
  kimId = (await kim.json("GET", "/api/me")).user.id;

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
  botId = (await A.json("POST", "/api/bots", { name: "Payroll Bot", instructions: "Answer payroll questions." }, 201))
    .bot.id;
  otherId = (
    await A.json(
      "POST",
      "/api/bots",
      { name: "Rota Bot", instructions: "Answer rota questions.", profile: "Knows who is on shift and when." },
      201,
    )
  ).bot.id;
});

afterAll(async () => {
  server?.close();
  await llm?.close();
  await app?.pool.end();
});

const names = async (c: Client) => (await c.json("GET", "/api/bots")).bots.map((b: any) => b.name);

describe("bot sharing", () => {
  it("a new bot is for everyone, with a private conversation each", async () => {
    const { bot } = await A.json("GET", `/api/bots/${botId}`);
    expect(bot).toMatchObject({ access: { mode: "everyone" }, conversations: "private", thinking: null, profile: "" });
    expect(await names(kim)).toEqual(["Payroll Bot", "Rota Bot"]);
  });

  it("only admins change sharing, and only towards this workspace's people and groups", async () => {
    expect(
      (await sam.req("PATCH", `/api/bots/${botId}`, { access: { mode: "selected", userIds: [samId] } })).status,
    ).toBe(403);
    // Members may list people to share with only when they may make bots (or own or edit one).
    expect((await sam.get("/api/bots/sharing-options")).status).toBe(200);
    await A.json("PATCH", "/api/bots/settings", { botCreators: "admins" });
    expect((await sam.get("/api/bots/sharing-options")).status).toBe(403);
    const bobId = (await B.json("GET", "/api/me")).user.id;
    for (const access of [
      { mode: "selected", userIds: [bobId] },
      { mode: "selected", groupIds: ["no-such-group"] },
      { mode: "some" },
    ])
      expect((await A.req("PATCH", `/api/bots/${botId}`, { access })).status).toBe(400);
    expect((await A.req("PATCH", `/api/bots/${botId}`, { thinking: "max" })).status).toBe(400);
    const opts = await A.json("GET", "/api/bots/sharing-options");
    expect(opts.people.map((p: any) => p.email).sort()).toEqual([
      "ann@share-a.example",
      "kim@share-a.example",
      "sam@share-a.example",
    ]);
  });

  it("selected people: the others don't see the bot, can't open it, run it or @mention it; admins still can", async () => {
    const { bot } = await A.json("PATCH", `/api/bots/${botId}`, { access: { mode: "selected", userIds: [samId] } });
    expect(bot.access).toEqual({ mode: "selected", userIds: [samId], groupIds: [] });
    expect(await names(sam)).toEqual(["Payroll Bot", "Rota Bot"]);
    expect(await names(kim)).toEqual(["Rota Bot"]);
    expect(await names(A)).toEqual(["Payroll Bot", "Rota Bot"]);

    expect((await kim.get(`/api/bots/${botId}`)).status).toBe(403);
    expect((await kim.get(`/api/bots/${botId}/dm`)).status).toBe(403);
    const run = await kim.post(`/api/bots/${botId}/run`, { input: "What is my salary?" });
    expect(run.status).toBe(403);
    expect((await run.json()).error).toContain("You don't have access to Payroll Bot");
    // In a room everyone is in, an @mention of a bot you may not use is refused and nothing is posted.
    const before = (await kim.json("GET", "/api/bots/rooms/general/messages")).messages.length;
    expect(
      (await kim.post("/api/bots/rooms/general/messages", { body: "@Payroll Bot what is my salary?" })).status,
    ).toBe(403);
    expect((await kim.json("GET", "/api/bots/rooms/general/messages")).messages.length).toBe(before);

    llm.script = () => ({ text: "Payday is the 28th." });
    expect((await sam.post(`/api/bots/${botId}/run`, { input: "When is payday?" })).status).toBe(202);
    expect((await A.post(`/api/bots/${botId}/run`, { input: "When is payday?" })).status).toBe(202);
    await worker.drain();
  });

  it("the database refuses the run too, whatever the route (bot_run_access trigger)", async () => {
    const insert = (userId: string, trigger: string) =>
      withTenant(app.db, tenantA, (tx) =>
        tx
          .insert(botRuns)
          .values({ id: crypto.randomUUID(), tenantId: tenantA, botId, trigger, input: "x", createdBy: userId }),
      );
    // drizzle wraps the database's error; its cause carries the trigger's message.
    const refused = (userId: string, trigger: string) =>
      insert(userId, trigger).then(
        () => "inserted",
        (e) => `${e?.cause?.message ?? e?.message}`,
      );
    for (const trigger of ["manual", "dm", "mention", "api"])
      expect(await refused(kimId, trigger)).toContain("bot_access_denied");
    await insert(samId, "manual");
    // Routines and triggers have no person to check.
    await withTenant(app.db, tenantA, (tx) =>
      tx.insert(botRuns).values({ id: crypto.randomUUID(), tenantId: tenantA, botId, trigger: "schedule", input: "x" }),
    );
  });

  it("a group from the identity provider opens the bot to its members", async () => {
    await withTenant(app.db, tenantA, async (tx) => {
      await tx
        .insert(scimUsers)
        .values({ id: "su-kim", tenantId: tenantA, userId: kimId, userName: "kim@share-a.example" });
      await tx.insert(scimGroups).values({ id: "g-finance", tenantId: tenantA, displayName: "Finance" });
      await tx.insert(scimGroupMembers).values({ tenantId: tenantA, groupId: "g-finance", scimUserId: "su-kim" });
    });
    expect((await A.json("GET", "/api/bots/sharing-options")).groups).toEqual([{ id: "g-finance", name: "Finance" }]);
    await A.json("PATCH", `/api/bots/${botId}`, { access: { mode: "selected", groupIds: ["g-finance"] } });
    expect(await names(kim)).toEqual(["Payroll Bot", "Rota Bot"]);
    expect(await names(sam)).toEqual(["Rota Bot"]);
    expect((await kim.post(`/api/bots/${botId}/run`, { input: "When is payday?" })).status).toBe(202);
    expect((await sam.post(`/api/bots/${botId}/run`, { input: "When is payday?" })).status).toBe(403);
    await worker.drain();
  });

  it("shared conversations: one conversation for everyone who may use the bot, and nobody else", async () => {
    await A.json("PATCH", `/api/bots/${botId}`, {
      access: { mode: "selected", userIds: [samId], groupIds: ["g-finance"] },
      conversations: "shared",
    });
    const s = await sam.json("GET", `/api/bots/${botId}/dm`);
    const k = await kim.json("GET", `/api/bots/${botId}/dm`);
    expect(s).toMatchObject({ shared: true, readOnly: false });
    expect(k.room.slug).toBe(s.room.slug);
    llm.script = () => ({ text: "Payday is the 28th." });
    const r = await sam.json("POST", `/api/bots/rooms/${s.room.slug}/messages`, { body: "When is payday?" }, 201);
    expect(r.runs).toHaveLength(1);
    await worker.drain();
    const seen = (await kim.json("GET", `/api/bots/rooms/${s.room.slug}/messages`)).messages;
    expect(seen.map((m: any) => [m.authorType, m.body])).toEqual([
      ["user", "When is payday?"],
      ["bot", expect.stringContaining("28th")],
    ]);
    await kim.json("POST", `/api/bots/rooms/${s.room.slug}/messages`, { body: "And the bonus?" }, 201);
    await worker.drain();
    expect((await kim.json("GET", "/api/bots/dms")).dms.find((d: any) => d.botId === botId)).toMatchObject({
      unread: false,
    });
    // Not a room in the room list, not another workspace's.
    expect((await sam.json("GET", "/api/bots/rooms")).rooms.map((x: any) => x.slug)).not.toContain(s.room.slug);
    expect((await B.get(`/api/bots/rooms/${s.room.slug}/messages`)).status).toBe(404);

    // Taken off the list: the shared conversation closes for that person.
    await A.json("PATCH", `/api/bots/${botId}`, { access: { mode: "selected", userIds: [samId] } });
    expect((await kim.get(`/api/bots/rooms/${s.room.slug}/messages`)).status).toBe(404);
    expect((await kim.post(`/api/bots/rooms/${s.room.slug}/messages`, { body: "hello?" })).status).toBe(404);
    expect((await kim.get(`/api/bots/${botId}/dm`)).status).toBe(403);
    expect((await kim.json("GET", "/api/bots/dms")).dms.some((d: any) => d.botId === botId)).toBe(false);

    // Back to private: each person's own conversation again.
    await A.json("PATCH", `/api/bots/${botId}`, { access: { mode: "everyone" }, conversations: "private" });
    const own = await kim.json("GET", `/api/bots/${botId}/dm`);
    expect(own).toMatchObject({ shared: false });
    expect(own.room.slug).not.toBe(s.room.slug);
    expect((await kim.get(`/api/bots/rooms/${s.room.slug}/messages`)).status).toBe(200);
  });

  it("thinking level reaches the model request in the provider's words; unset sends nothing", async () => {
    llm.script = () => ({ text: "Done." });
    await sam.post(`/api/bots/${botId}/run`, { input: "Think about payday." });
    await worker.drain();
    expect(llm.requests.at(-1)!.body.reasoning).toBeUndefined();
    await A.json("PATCH", `/api/bots/${botId}`, { thinking: "high" });
    await sam.post(`/api/bots/${botId}/run`, { input: "Think about payday." });
    await worker.drain();
    expect(llm.requests.at(-1)!.body.reasoning).toEqual({ effort: "high" });
    await A.json("PATCH", `/api/bots/${botId}`, { thinking: "off" });
    await sam.post(`/api/bots/${botId}/run`, { input: "Think about payday." });
    await worker.drain();
    expect(llm.requests.at(-1)!.body.reasoning).toEqual({ effort: "none", exclude: true });
  });

  it("how other bots see it: a bot is told about the other bots, with their descriptions", async () => {
    const system = JSON.stringify(llm.requests.at(-1)!.body.messages[0]);
    expect(system).toContain("@Rota Bot: Knows who is on shift and when.");
    expect(system).not.toContain("@Payroll Bot");
    void otherId;
  });
});
