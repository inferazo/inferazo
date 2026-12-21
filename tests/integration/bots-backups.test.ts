import http from "node:http";
import {
  BotBroker,
  BotWorker,
  CHECK_SYSTEM,
  createRun,
  ensureGeneralRoom,
  InProcessSandbox,
  normaliseBot,
  StubGateway,
} from "@inferazo/bots";
import { type AppConfig, loadConfig } from "@inferazo/core";
import {
  activityLog,
  botRuns,
  bots,
  createDb,
  type Db,
  modelSources,
  PgSpendMeter,
  roomMessages,
  tenantSettings,
  withTenant,
} from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { T } from "./env";
import { type FakeAgentLlm, lastUser, startFakeAgentLlm } from "./fake-agent-llm";

// Bots' backup models and second opinion, on the real database and broker (in-process sandbox, scripted model).
const A = "tenant-bots-backups";
let app: { db: Db; pool: pg.Pool };
let owner: pg.Client;
let llm: FakeAgentLlm;
let down: http.Server;
let downHits = 0;
let broker: BotBroker;
let server: http.Server;
let worker: BotWorker;
let cfg: AppConfig;
const BROKEN = "src-broken";

beforeAll(async () => {
  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_unit") });
  await owner.connect();
  await owner.query(
    "insert into organization (id, name, slug, created_at) values ($1, $1, $1, now()) on conflict do nothing",
    [A],
  );
  await owner.query(
    "insert into tenant_settings (tenant_id, plan, spend_cap_usd) values ($1, 'onprem', null) on conflict do nothing",
    [A],
  );
  app = createDb(T.appUrl("iz_unit"), 4);
  llm = await startFakeAgentLlm();
  // A model server that is overloaded: every call gets a 503.
  down = http.createServer((_req, res) => {
    downHits++;
    res.writeHead(503, { "content-type": "application/json" });
    res.end('{"error":{"message":"overloaded"}}');
  });
  await new Promise<void>((r) => down.listen(0, "127.0.0.1", r));
  const downUrl = `http://127.0.0.1:${(down.address() as { port: number }).port}/v1`;
  await withTenant(app.db, A, async (tx) => {
    await tx
      .insert(modelSources)
      .values({ id: BROKEN, tenantId: A, kind: "local", name: "Broken box", baseUrl: downUrl, models: ["big-model"] })
      .onConflictDoNothing();
    await tx
      .update(tenantSettings)
      .set({ modelFallbacks: { bots: ["builtin::local-qwen"] } })
      .where(eq(tenantSettings.tenantId, A));
  });
  const base = loadConfig();
  cfg = { ...base, mode: "onprem", localModel: { baseUrl: `${llm.url}/v1`, model: "local-qwen" } };
  broker = new BotBroker({ db: app.db, config: cfg, gateway: new StubGateway(), meter: new PgSpendMeter(app.db) });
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
  down?.close();
  await llm?.close();
  await owner?.end();
  await app?.pool.end();
});

async function newBot(over: Record<string, unknown>) {
  const b = normaliseBot({ name: `Bot ${Math.random().toString(36).slice(2, 7)}`, instructions: "Help.", ...over });
  const [row] = await withTenant(app.db, A, (tx) =>
    tx
      .insert(bots)
      .values({ id: crypto.randomUUID(), tenantId: A, createdBy: "u1", ...b } as any)
      .returning(),
  );
  return row!;
}

describe("bots: backup models and second opinion", () => {
  it("a bot whose model server answers 503 is answered by the workspace's backup for bots", async () => {
    const bot = await newBot({ modelSourceId: BROKEN, model: "big-model" });
    llm.script = () => ({ text: "Answered by the backup." });
    downHits = 0;
    const r0 = await withTenant(app.db, A, (tx) =>
      createRun(tx, A, { botId: bot.id, trigger: "manual", input: "Hello", createdBy: "u1" }),
    );
    await worker.drain();
    const [r] = await withTenant(app.db, A, (tx) =>
      tx
        .select()
        .from(botRuns)
        .where(and(eq(botRuns.tenantId, A), eq(botRuns.id, r0.id))),
    );
    expect(r?.status).toBe("done");
    expect(r?.result).toBe("Answered by the backup.");
    expect(downHits).toBeGreaterThan(0);
    expect(llm.requests.at(-1)?.body.model).toBe("local-qwen");
    const acts = await withTenant(app.db, A, (tx) =>
      tx.select().from(activityLog).where(eq(activityLog.targetId, r0.id)),
    );
    const fb = acts.find((x) => x.action === "model.fallback");
    expect(fb?.detail).toMatchObject({ use: "bots", failed_model: "big-model", answered_by: "local-qwen" });
  });

  it("the bot's checker reviews its reply in a room; issues are saved on the message", async () => {
    const bot = await newBot({ checkerModel: "builtin::local-qwen" });
    const room = await withTenant(app.db, A, (tx) => ensureGeneralRoom(tx, A, "u1"));
    llm.script = (body) => {
      const sys = String(body.messages?.[0]?.content ?? "");
      if (sys.startsWith(CHECK_SYSTEM.slice(0, 30)))
        return { text: /Tuesday/.test(lastUser(body)) ? '{"issues": ["No source says Tuesday."]}' : '{"issues": []}' };
      return { text: "The office opens on Tuesday." };
    };
    const r0 = await withTenant(app.db, A, (tx) =>
      createRun(tx, A, { botId: bot.id, trigger: "mention", input: "When do we open?", roomId: room.id }),
    );
    await worker.drain();
    let check: unknown = null;
    for (let i = 0; i < 40 && !check; i++) {
      await new Promise((ok) => setTimeout(ok, 100));
      const [m] = await withTenant(app.db, A, (tx) =>
        tx
          .select()
          .from(roomMessages)
          .where(and(eq(roomMessages.tenantId, A), eq(roomMessages.runId, r0.id))),
      );
      check = m?.check ?? null;
      if (check) expect(m?.body).toBe("The office opens on Tuesday.");
    }
    expect(check).toEqual({ model: "local-qwen", status: "issues", issues: ["No source says Tuesday."] });
  });
});
