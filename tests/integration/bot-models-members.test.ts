import type http from "node:http";
import { BotBroker, BotWorker, InProcessSandbox, RoutinesGateway, StubGateway } from "@inferazo/bots";
import { loadConfig } from "@inferazo/core";
import { createDb, type Db, modelUsage, PgSpendMeter, tenantSettings, withTenant } from "@inferazo/db";
import { and, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { type FakeAgentLlm, startFakeAgentLlm } from "./fake-agent-llm";
import { type Client, newTenant, signIn } from "./helpers";

/**
 * A model per bot and per routine, and members' own bots, over HTTP on Inferazo Cloud (saas mode; gap list #1 and #4,
 * 18 Dec 2026): the picker's list, the bot's and the routine's model in the model request, the bot's own backup,
 * admins limiting members' models, "Who can make bots", a member's private bot, editors, and the limits a member's
 * bot is held to.
 */
const env = inject("saas");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;
const QWEN = "builtin::qwen/qwen4-35b-a3b";
const GEMMA = "builtin::google/gemma-4-26b-a4b-it";

let A: Client;
let sam: Client;
let kim: Client;
let tenantA = "";
let samId = "";
let kimId = "";
let llm: FakeAgentLlm;
let app: { db: Db; pool: import("pg").Pool };
let server: http.Server;
let worker: BotWorker;
let adminBot = "";
let samBot = "";

const lastModel = () => llm.requests.at(-1)?.body.model;

beforeAll(async () => {
  ({ c: A, tenantId: tenantA } = await newTenant(base, outbox, "ann@models-a.example", "Models A"));
  for (const email of ["sam@models-a.example", "kim@models-a.example"])
    await A.json("POST", "/api/admin/invitations", { email, role: "member" }, 201);
  sam = await signIn(base, outbox, "sam@models-a.example");
  kim = await signIn(base, outbox, "kim@models-a.example");
  const { invitations } = await A.json("GET", "/api/admin/members");
  for (const [c, email] of [
    [sam, "sam@models-a.example"],
    [kim, "kim@models-a.example"],
  ] as const)
    await c.json("POST", "/api/invitations/accept", { id: invitations.find((i: any) => i.email === email).id });
  samId = (await sam.json("GET", "/api/me")).user.id;
  kimId = (await kim.json("GET", "/api/me")).user.id;

  llm = await startFakeAgentLlm();
  llm.script = () => ({ text: "Done." });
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

describe("a model per bot and per routine", () => {
  it("the picker lists the trial's models with where they run and a price", async () => {
    const m = await A.json("GET", "/api/bots/models");
    expect(m.options.map((o: any) => o.id)).toEqual(expect.arrayContaining([QWEN, GEMMA]));
    for (const o of m.options) {
      expect(o.where).toBe("Runs on our cloud, zero data retention");
      expect(o.cost).toBeTruthy();
    }
    expect(m.defaultLabel).toContain("Qwen4");
    expect(m.memberModels).toBeNull();
  });

  it("a bot runs on its own model; the workspace default when none is picked; a model not allowed is refused", async () => {
    adminBot = (await A.json("POST", "/api/bots", { name: "Drafts", instructions: "Draft replies." }, 201)).bot.id;
    await A.post(`/api/bots/${adminBot}/run`, { input: "Hello" });
    await worker.drain();
    expect(lastModel()).toBe("qwen/qwen4-35b-a3b");

    const { bot } = await A.json("PATCH", `/api/bots/${adminBot}`, { modelOption: GEMMA });
    expect(bot).toMatchObject({ model: "google/gemma-4-26b-a4b-it", modelSourceId: null });
    await A.post(`/api/bots/${adminBot}/run`, { input: "Hello" });
    await worker.drain();
    expect(lastModel()).toBe("google/gemma-4-26b-a4b-it");
    // Metering follows the model that answered.
    const [row] = await withTenant(app.db, tenantA, (tx) =>
      tx
        .select()
        .from(modelUsage)
        .where(and(eq(modelUsage.tenantId, tenantA), eq(modelUsage.botId, adminBot)))
        .orderBy(desc(modelUsage.createdAt))
        .limit(1),
    );
    expect(row?.model).toBe("google/gemma-4-26b-a4b-it");

    expect((await A.req("PATCH", `/api/bots/${adminBot}`, { modelOption: "builtin::openai/gpt-9" })).status).toBe(400);
    expect((await A.req("PATCH", `/api/bots/${adminBot}`, { backupModel: "builtin::nope" })).status).toBe(400);
    const v1 = await A.json("GET", "/api/bots");
    expect(v1.bots.find((b: any) => b.id === adminBot).model).toBe("google/gemma-4-26b-a4b-it");
  });

  it("its own backup model answers when its model fails", async () => {
    await A.json("PATCH", `/api/bots/${adminBot}`, { backupModel: QWEN });
    // Its own model is overloaded (503); the backup answers.
    llm.failModels = new Set(["google/gemma-4-26b-a4b-it"]);
    llm.script = () => ({ text: "From the backup." });
    const before = llm.requests.length;
    await A.post(`/api/bots/${adminBot}/run`, { input: "Hello" });
    await worker.drain();
    llm.failModels = undefined;
    llm.script = () => ({ text: "Done." });
    const tried = llm.requests.slice(before).map((r) => r.body.model);
    expect(tried).toContain("google/gemma-4-26b-a4b-it");
    expect(lastModel()).toBe("qwen/qwen4-35b-a3b");
  });

  it("a routine's own model wins over the bot's", async () => {
    const r = await A.json(
      "POST",
      "/api/bots/routines",
      {
        botId: adminBot,
        name: "Morning drafts",
        instructions: "Draft the morning notes.",
        schedule: { kind: "weekdays", time: "09:00" },
        model: QWEN,
      },
      201,
    );
    expect(r.routine.model).toBe(QWEN);
    await A.json("PATCH", `/api/bots/${adminBot}`, { backupModel: null });
    await A.json("POST", `/api/bots/routines/${r.routine.id}/run`, undefined, 202);
    await worker.drain();
    expect(lastModel()).toBe("qwen/qwen4-35b-a3b");
    expect(
      (await A.req("PATCH", `/api/bots/routines/${r.routine.id}`, { model: "builtin::openai/gpt-9" })).status,
    ).toBe(400);
    await A.json("PATCH", `/api/bots/routines/${r.routine.id}`, { model: null });
  });
});

describe("members' own bots", () => {
  it("new workspaces let everyone make bots; a member's bot is private to them", async () => {
    expect(await sam.json("GET", "/api/bots/settings")).toMatchObject({ botCreators: "everyone", canCreate: true });
    expect((await sam.json("GET", "/api/bots")).canCreate).toBe(true);
    const { bot } = await sam.json("POST", "/api/bots", { name: "Sam helper", instructions: "Help Sam." }, 201);
    samBot = bot.id;
    expect(bot.access).toEqual({ mode: "selected", userIds: [samId], groupIds: [] });
    expect(bot.createdBy).toBe(samId);
    // No Vault for members' bots unless members may save their own logins.
    expect(bot.scopes.vault).toBeUndefined();
    expect((await kim.json("GET", "/api/bots")).bots.map((b: any) => b.id)).not.toContain(samBot);
    expect((await kim.get(`/api/bots/${samBot}`)).status).toBe(403);
    expect((await kim.req("PATCH", `/api/bots/${samBot}`, { name: "Mine now" })).status).toBe(404);
    // Admins see and can change it; their sidebar leaves it out.
    const mine = (await sam.json("GET", "/api/bots")).bots.find((b: any) => b.id === samBot);
    expect(mine).toMatchObject({ myRole: "owner", othersPrivate: false });
    const seen = (await A.json("GET", "/api/bots")).bots.find((b: any) => b.id === samBot);
    expect(seen).toMatchObject({ myRole: "admin", othersPrivate: true, ownerName: expect.any(String) });
    await A.json("PATCH", `/api/bots/${samBot}`, { profile: "Sam's own helper." });
    // The owner runs it.
    expect((await sam.post(`/api/bots/${samBot}/run`, { input: "Hi" })).status).toBe(202);
    await worker.drain();
  });

  it("a member can't give their bot more than they have", async () => {
    const no = async (patch: Record<string, unknown>, status = 403) =>
      expect((await sam.req("PATCH", `/api/bots/${samBot}`, patch)).status).toBe(status);
    await no({ approvalMode: "never" }, 400); // refused in the trial for everyone
    await no({ coordinator: true });
    await no({ maxMinutes: 30 });
    await no({ sendCapPerDay: 100 });
    await no({ scopes: { workspace: "read_write" } });
    await no({ scopes: { vault: "read" } });
    await no({ scopes: { inbox: "read" } });
    // Within the limits is fine.
    await sam.json("PATCH", `/api/bots/${samBot}`, { maxMinutes: 5, scopes: { workspace: "read", docs: "read" } });
    // An admin may raise them; the member then keeps what the admin gave while changing other things.
    await A.json("PATCH", `/api/bots/${samBot}`, { maxMinutes: 30 });
    await sam.json("PATCH", `/api/bots/${samBot}`, { name: "Sam helper 2" });
  });

  it("editors change the bot but can't delete it or change who edits it; the owner can", async () => {
    expect((await sam.json("GET", "/api/bots/sharing-options")).people.length).toBe(3);
    const { bot } = await sam.json("PATCH", `/api/bots/${samBot}`, { editors: { userIds: [kimId] } });
    expect(bot.editors).toEqual({ userIds: [kimId] });
    expect(bot.access.userIds).toEqual(expect.arrayContaining([samId, kimId]));
    const k = (await kim.json("GET", "/api/bots")).bots.find((b: any) => b.id === samBot);
    expect(k.myRole).toBe("editor");
    await kim.json("PATCH", `/api/bots/${samBot}`, { instructions: "Help Sam and Kim." });
    expect((await kim.req("PATCH", `/api/bots/${samBot}`, { editors: {} })).status).toBe(403);
    expect((await kim.del(`/api/bots/${samBot}`)).status).toBe(403);
  });

  it("admins limit the models members may pick; a member's bot off the list moves to the default", async () => {
    await sam.json("PATCH", `/api/bots/${samBot}`, { modelOption: GEMMA });
    expect((await sam.req("PATCH", "/api/bots/settings", { memberBotModels: [QWEN] })).status).toBe(403);
    expect((await A.req("PATCH", "/api/bots/settings", { memberBotModels: ["builtin::nope"] })).status).toBe(400);
    await A.json("PATCH", "/api/bots/settings", { memberBotModels: [QWEN] });
    const m = await sam.json("GET", "/api/bots/models");
    expect(m.options.map((o: any) => o.id)).toEqual([QWEN]);
    expect(m.restricted).toBe(true);
    expect((await sam.req("PATCH", `/api/bots/${samBot}`, { backupModel: GEMMA })).status).toBe(400);
    // Admins still pick any model, also for their own bots.
    expect((await A.json("GET", "/api/bots/models")).options.length).toBeGreaterThan(1);
    await sam.post(`/api/bots/${samBot}/run`, { input: "Hi" });
    await worker.drain();
    expect(lastModel()).toBe("qwen/qwen4-35b-a3b");
    await A.json("PATCH", "/api/bots/settings", { memberBotModels: null });
  });

  it("Admins only: members can't make bots, but keep the ones they have", async () => {
    await A.json("PATCH", "/api/bots/settings", { botCreators: "admins" });
    expect((await kim.json("GET", "/api/bots/settings")).canCreate).toBe(false);
    expect((await kim.json("GET", "/api/bots")).canCreate).toBe(false);
    expect((await kim.req("POST", "/api/bots", { name: "Kim bot", instructions: "x" })).status).toBe(403);
    await sam.json("PATCH", `/api/bots/${samBot}`, { profile: "Still mine." });
    await A.json("PATCH", "/api/bots/settings", { botCreators: "everyone" });
    expect((await sam.del(`/api/bots/${samBot}`)).status).toBe(200);
    const [s] = await withTenant(app.db, tenantA, (tx) =>
      tx.select().from(tenantSettings).where(eq(tenantSettings.tenantId, tenantA)),
    );
    expect(s?.botCreators).toBe("everyone");
  });
});
