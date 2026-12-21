import type http from "node:http";
import { BotBroker, BotWorker, createRun, InProcessSandbox, normaliseBot, StubGateway } from "@inferazo/bots";
import { type AppConfig, loadConfig } from "@inferazo/core";
import {
  activityLog,
  bots,
  createDb,
  type Db,
  deliverRoutineReport,
  PgSpendMeter,
  pages,
  pageVersions,
  type ReportMail,
  routines,
  withTenant,
} from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { T } from "./env";
import { type FakeAgentLlm, startFakeAgentLlm, toolResults } from "./fake-agent-llm";

/**
 * Pages made by bots, through the real broker and run loop: pages.save builds a sandboxed app page (a new version
 * when saved again under the same title); a routine with "report page" on publishes each run's reply as the newest
 * version of its report page and emails it to workspace members (with a link) and allowed outside addresses (text
 * only), never to anyone else; another workspace sees none of it.
 */
const A = "tenant-a-pages";
const B = "tenant-b-pages";
let app: { db: Db; pool: pg.Pool };
let owner: pg.Client;
let llm: FakeAgentLlm;
let server: http.Server;
let worker: BotWorker;
let cfg: AppConfig;
const sent: ReportMail[] = [];

async function newBot(tenantId: string) {
  const b = normaliseBot({
    name: `Bot ${Math.random().toString(36).slice(2, 7)}`,
    instructions: "Reports.",
    scopes: {},
  } as any);
  const [row] = await withTenant(app.db, tenantId, (tx) =>
    tx
      .insert(bots)
      .values({ id: crypto.randomUUID(), tenantId, createdBy: "u-pages", ...b } as any)
      .returning(),
  );
  return row!;
}

async function run(tenantId: string, botId: string, input: string, routineId?: string) {
  const r = await withTenant(app.db, tenantId, (tx) =>
    createRun(tx, tenantId, {
      botId,
      trigger: routineId ? "schedule" : "manual",
      input,
      createdBy: "u-pages",
      routineId,
    } as any),
  );
  await worker.drain();
  return r.id;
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
  await owner.query(
    `insert into "user" (id, name, email, email_verified, created_at, updated_at)
     values ('u-pages', 'Pat', 'pat@pages-a.example', true, now(), now()) on conflict do nothing`,
  );
  await owner.query(
    `insert into member (id, organization_id, user_id, role, created_at)
     values ('m-pages', $1, 'u-pages', 'owner', now()) on conflict do nothing`,
    [A],
  );
  await owner.query("update tenant_settings set report_email_allow = $2 where tenant_id = $1", [
    A,
    JSON.stringify(["@client.example"]),
  ]);
  app = createDb(T.appUrl("iz_unit"), 4);
  llm = await startFakeAgentLlm();
  cfg = { ...loadConfig(), mode: "onprem", localModel: { baseUrl: `${llm.url}/v1`, model: "local-qwen" } };
  const broker = new BotBroker({
    db: app.db,
    config: cfg,
    gateway: new StubGateway(),
    meter: new PgSpendMeter(app.db),
  });
  server = await broker.listen(0, "127.0.0.1");
  const port = (server.address() as { port: number }).port;
  worker = new BotWorker({
    db: app.db,
    broker,
    sandbox: new InProcessSandbox(),
    brokerUrlForSandbox: `http://127.0.0.1:${port}`,
    reportMail: async (m) => {
      sent.push(m);
    },
    appUrl: "https://app.example",
  });
});

afterAll(async () => {
  server?.close();
  await llm?.close();
  await owner?.end();
  await app?.pool.end();
});

const HTML = (n: number) => `<!doctype html><html><body><h1>Checklist ${n}</h1></body></html>`;

describe("pages made by bots", () => {
  it("pages.save builds an app page, and saving the same title again makes version 2", async () => {
    const bot = await newBot(A);
    for (const n of [1, 2]) {
      llm.script = (body) =>
        toolResults(body).length === 0
          ? { toolCalls: [{ name: "pages.save", args: { title: "Move checklist", html: HTML(n), data: { n } } }] }
          : { text: "Saved." };
      await run(A, bot.id, "Build me a moving checklist page");
    }
    const rows = await withTenant(app.db, A, (tx) =>
      tx
        .select()
        .from(pages)
        .where(and(eq(pages.tenantId, A), eq(pages.botId, bot.id))),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "app", title: "Move checklist", currentVersion: 2, createdBy: "u-pages" });
    const vs = await withTenant(app.db, A, (tx) =>
      tx
        .select()
        .from(pageVersions)
        .where(and(eq(pageVersions.tenantId, A), eq(pageVersions.pageId, rows[0]!.id))),
    );
    expect(vs.map((v) => v.version).sort()).toEqual([1, 2]);
    expect(vs.find((v) => v.version === 2)?.data).toEqual({ n: 2 });
    // Another workspace can't see it, even by id.
    const other = await withTenant(app.db, B, (tx) => tx.select().from(pages).where(eq(pages.id, rows[0]!.id)));
    expect(other).toEqual([]);
  });

  it("pages.save_live saves declarative blocks bound only to what the person may use, never opened to links", async () => {
    const bot = await newBot(A);
    const blocks = [
      { type: "text", text: "Open invoices" },
      {
        id: "chase",
        type: "button",
        label: "Chase",
        runAsOwner: true,
        action: { kind: "ask_bot", botId: bot.id, prompt: "Draft a chaser" },
      },
    ];
    let options = "";
    llm.script = (body) => {
      const done = toolResults(body);
      if (done.length === 0) return { toolCalls: [{ name: "pages.live_options", args: {} }] };
      if (done.length === 1) {
        options = String(done[0]);
        return { toolCalls: [{ name: "pages.save_live", args: { title: "Invoices live", blocks } }] };
      }
      if (done.length === 2)
        return {
          toolCalls: [
            {
              name: "pages.save_live",
              args: {
                title: "Bad live",
                blocks: [{ type: "button", label: "x", action: { kind: "ask_bot", botId: "not-a-bot", prompt: "x" } }],
              },
            },
          ],
        };
      if (done.length === 3)
        return {
          toolCalls: [
            {
              name: "pages.save_live",
              args: { title: "Script", blocks: [{ type: "html", html: "<script>alert(1)</script>" }] },
            },
          ],
        };
      return { text: String(done.at(-1)) };
    };
    await run(A, bot.id, "Make me a page tracking open invoices with a chase button");
    expect(JSON.parse(options).bots.map((b: { id: string }) => b.id)).toContain(bot.id);
    const rows = await withTenant(app.db, A, (tx) => tx.select().from(pages).where(eq(pages.botId, bot.id)));
    expect(rows.map((r) => [r.kind, r.title])).toEqual([["live", "Invoices live"]]);
    const [v] = await withTenant(app.db, A, (tx) =>
      tx.select().from(pageVersions).where(eq(pageVersions.pageId, rows[0]!.id)),
    );
    const doc = JSON.parse(v!.content);
    expect(doc.blocks[1].action.botId).toBe(bot.id);
    // The page's owner turns link access on; a bot never does.
    expect(doc.blocks[1].runAsOwner).toBeUndefined();
  });

  it("refuses a page that isn't a whole HTML document", async () => {
    const bot = await newBot(A);
    llm.script = (body) =>
      toolResults(body).length === 0
        ? { toolCalls: [{ name: "pages.save", args: { title: "Bad", html: "<div>half</div>" } }] }
        : { text: String(toolResults(body)[0]) };
    await run(A, bot.id, "Build a page");
    const rows = await withTenant(app.db, A, (tx) => tx.select().from(pages).where(eq(pages.botId, bot.id)));
    expect(rows).toEqual([]);
  });

  it("a scheduled report publishes each run as a new version and emails members and allowed addresses only", async () => {
    const bot = await newBot(A);
    const routineId = crypto.randomUUID();
    await withTenant(app.db, A, (tx) =>
      tx.insert(routines).values({
        id: routineId,
        tenantId: A,
        botId: bot.id,
        name: "Weekly overdue invoices",
        trigger: "schedule",
        cron: "0 9 * * 1",
        timezone: "UTC",
        instructions: "List overdue invoices",
        createdBy: "u-pages",
        deliver: "none",
        reportPage: true,
        // A stranger saved here directly (the editor refuses it) must still not be emailed.
        reportEmailTo: ["pat@pages-a.example", "ana@client.example", "eve@stranger.example"],
      } as any),
    );
    sent.length = 0;
    llm.script = () => ({ text: "| Client | Overdue |\n|---|---|\n| Kiln | 1200 |\n| Smith | 300 |" });
    const r1 = await run(A, bot.id, "List overdue invoices", routineId);
    llm.script = () => ({ text: "| Client | Overdue |\n|---|---|\n| Kiln | 0 |\n| Smith | 300 |" });
    await run(A, bot.id, "List overdue invoices", routineId);

    const [page] = await withTenant(app.db, A, (tx) =>
      tx
        .select()
        .from(pages)
        .where(and(eq(pages.tenantId, A), eq(pages.sourceType, "routine"), eq(pages.sourceId, routineId))),
    );
    expect(page).toMatchObject({
      kind: "report",
      title: "Weekly overdue invoices",
      workspace: true,
      currentVersion: 2,
    });
    expect(sent.map((m) => m.to).sort()).toEqual([
      "ana@client.example",
      "ana@client.example",
      "pat@pages-a.example",
      "pat@pages-a.example",
    ]);
    const toMember = sent.find((m) => m.to === "pat@pages-a.example")!;
    expect(toMember.text).toContain(`https://app.example/pages/${page!.id}`);
    expect(toMember.text).toContain("| Kiln | 1200 |");
    const outside = sent.find((m) => m.to === "ana@client.example")!;
    expect(outside.text).not.toContain("/pages/");

    // Delivering the same run again changes nothing.
    expect(await deliverRoutineReport(app.db, A, r1, { appUrl: "https://app.example" })).toBeNull();
    const again = await withTenant(app.db, A, (tx) => tx.select().from(pages).where(eq(pages.id, page!.id)));
    expect(again[0]?.currentVersion).toBe(2);

    const log = await withTenant(app.db, A, (tx) =>
      tx
        .select()
        .from(activityLog)
        .where(and(eq(activityLog.tenantId, A), eq(activityLog.action, "page.report_sent"))),
    );
    expect(log.length).toBeGreaterThanOrEqual(2);
    expect(log[0]?.detail).toMatchObject({ recipients: 2, refused: 1 });
  });
});
