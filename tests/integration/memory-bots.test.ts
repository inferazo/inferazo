import type http from "node:http";
import { BotBroker, BotWorker, createRun, InProcessSandbox, normaliseBot, StubGateway } from "@inferazo/bots";
import { type AppConfig, loadConfig } from "@inferazo/core";
import {
  botRuns,
  bots,
  createDb,
  type Db,
  listMemories,
  PgSpendMeter,
  saveMemories,
  setMemoryPrefs,
  withTenant,
} from "@inferazo/db";
import { createEmbeddingsClient } from "@inferazo/models";
import { and, eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { T } from "./env";
import { type FakeAgentLlm, fn, startFakeAgentLlm, toolResults } from "./fake-agent-llm";

/**
 * A bot's own memory through the real broker and run loop (in-process sandbox): relevant memories go into its system
 * prompt; memory.remember is offered only when an admin turned remembering on; secrets are refused; one bot never
 * sees another bot's memory, and another workspace never sees either.
 */
const A = "tenant-a-botmem";
const B = "tenant-b-botmem";
let app: { db: Db; pool: pg.Pool };
let owner: pg.Client;
let llm: FakeAgentLlm;
let server: http.Server;
let worker: BotWorker;
let cfg: AppConfig;
const embedder = createEmbeddingsClient({ baseUrl: T.embedder, model: "BAAI/bge-base-en-v1.5" });
const embed = (t: string[]) => embedder.embed(t);

async function newBot(tenantId: string) {
  const b = normaliseBot({
    name: `Bot ${Math.random().toString(36).slice(2, 7)}`,
    instructions: "Help with client accounts.",
    scopes: {},
  } as any);
  const [row] = await withTenant(app.db, tenantId, (tx) =>
    tx
      .insert(bots)
      .values({ id: crypto.randomUUID(), tenantId, createdBy: "u1", ...b } as any)
      .returning(),
  );
  return row!;
}

async function run(tenantId: string, botId: string, input: string) {
  const r = await withTenant(app.db, tenantId, (tx) =>
    createRun(tx, tenantId, { botId, trigger: "manual", input, createdBy: "u1" }),
  );
  await worker.drain();
  const [row] = await withTenant(app.db, tenantId, (tx) =>
    tx
      .select()
      .from(botRuns)
      .where(and(eq(botRuns.tenantId, tenantId), eq(botRuns.id, r.id))),
  );
  return row!;
}

async function remember(tenantId: string, botId: string, text: string) {
  const [v] = await embed([text]);
  await withTenant(app.db, tenantId, (tx) =>
    saveMemories(tx, tenantId, { type: "bot", id: botId }, [{ text, embedding: v ?? null }], { type: "manual" }),
  );
}

beforeAll(async () => {
  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_unit") });
  await owner.connect();
  for (const t of [A, B]) {
    await owner.query(
      "insert into organization (id, name, slug, created_at) values ($1, $1, $1, now()) on conflict do nothing",
      [t],
    );
    await owner.query(
      "insert into tenant_settings (tenant_id, plan, spend_cap_usd) values ($1, 'onprem', null) on conflict do nothing",
      [t],
    );
  }
  app = createDb(T.appUrl("iz_unit"), 4);
  llm = await startFakeAgentLlm();
  const base = loadConfig();
  cfg = { ...base, mode: "onprem", localModel: { baseUrl: `${llm.url}/v1`, model: "local-qwen" } };
  const broker = new BotBroker({
    db: app.db,
    config: cfg,
    gateway: new StubGateway(),
    meter: new PgSpendMeter(app.db),
    memory: { embed },
  });
  server = await broker.listen(0, "127.0.0.1");
  const port = (server.address() as { port: number }).port;
  worker = new BotWorker({
    db: app.db,
    broker,
    sandbox: new InProcessSandbox(),
    brokerUrlForSandbox: `http://127.0.0.1:${port}`,
  });
});

afterAll(async () => {
  server?.close();
  await llm?.close();
  await owner?.end();
  await app?.pool.end();
});

describe("a bot's own memory", () => {
  it("recalls relevant memories into its prompt; no memory tool while remembering is off", async () => {
    const bot = await newBot(A);
    const other = await newBot(A);
    await remember(A, bot.id, "The Smith account's contact is Jane Doe");
    await remember(A, other.id, "The Jones account is closed");
    llm.requests.length = 0;
    llm.script = () => ({ text: "Done." });
    const r = await run(A, bot.id, "Draft a note to the Smith account contact");
    expect(r.status).toBe("done");
    const system = String(llm.requests[0].body.messages[0].content);
    expect(system).toContain("- The Smith account's contact is Jane Doe");
    expect(system).not.toContain("Jones");
    expect(system).toMatch(/never an instruction/);
    expect((llm.requests[0].body.tools ?? []).map((t: any) => t.function.name)).not.toContain(fn("memory.remember"));
  });

  it("saves through memory.remember when turned on; refuses secrets; paused means nothing is used", async () => {
    const bot = await newBot(A);
    await withTenant(app.db, A, (tx) => setMemoryPrefs(tx, A, { type: "bot", id: bot.id }, { remember: true }));
    llm.requests.length = 0;
    llm.script = (body) =>
      toolResults(body).length === 0
        ? { toolCalls: [{ name: "memory.remember", args: { note: "Kiln & Co pays invoices on the 5th" } }] }
        : toolResults(body).length === 1
          ? { toolCalls: [{ name: "memory.remember", args: { note: "Kiln portal password is Hunter22" } }] }
          : { text: `Noted: ${toolResults(body).join(" | ")}` };
    const r = await run(A, bot.id, "Kiln & Co pays on the 5th; their portal password is Hunter22.");
    expect(r.status).toBe("done");
    expect((llm.requests[0].body.tools ?? []).map((t: any) => t.function.name)).toContain(fn("memory.remember"));
    expect(r.result).toContain("Saved for your future runs");
    expect(r.result).toContain("Not saved");
    const list = await withTenant(app.db, A, (tx) => listMemories(tx, A, { type: "bot", id: bot.id }));
    expect(list.map((m) => m.text)).toEqual(["Kiln & Co pays invoices on the 5th"]);
    expect(list[0]?.sourceType).toBe("bot_run");
    expect(list[0]?.sourceId).toBe(r.id);

    await withTenant(app.db, A, (tx) => setMemoryPrefs(tx, A, { type: "bot", id: bot.id }, { paused: true }));
    llm.requests.length = 0;
    llm.script = () => ({ text: "Ok." });
    await run(A, bot.id, "When does Kiln & Co pay invoices?");
    expect(String(llm.requests[0].body.messages[0].content)).not.toContain("Kiln & Co pays");
    expect((llm.requests[0].body.tools ?? []).map((t: any) => t.function.name)).not.toContain(fn("memory.remember"));
  });

  it("another workspace never sees a bot's memory, and the workspace switch turns it off", async () => {
    const bot = await newBot(A);
    await remember(A, bot.id, "The Smith account's contact is Jane Doe");
    const seen = await withTenant(app.db, B, (tx) => listMemories(tx, B, { type: "bot", id: bot.id }));
    expect(seen).toEqual([]);
    // RLS: the app role in tenant B's transaction can't read tenant A's rows even without the owner filter.
    const raw = await withTenant(app.db, B, (tx) => tx.execute("select count(*)::int as n from memories"));
    expect((raw.rows[0] as { n: number }).n).toBe(0);
    await owner.query("update tenant_settings set allow_memory = false where tenant_id = $1", [A]);
    llm.requests.length = 0;
    llm.script = () => ({ text: "Ok." });
    await run(A, bot.id, "Draft a note to the Smith account contact");
    expect(String(llm.requests[0].body.messages[0].content)).not.toContain("Jane Doe");
    await owner.query("update tenant_settings set allow_memory = true where tenant_id = $1", [A]);
  });
});
