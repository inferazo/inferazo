import type http from "node:http";
import { BotBroker, BotWorker, InProcessSandbox, RoutinesGateway, StubGateway } from "@inferazo/bots";
import { loadConfig } from "@inferazo/core";
import { createDb, type Db, PgSpendMeter } from "@inferazo/db";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type FakeAgentLlm, startFakeAgentLlm, toolResults } from "./fake-agent-llm";
import { type Client, newTenant, openRunRows } from "./helpers";

/**
 * Bots working together (saas, over HTTP, with an in-process worker on the same database): a coordinator in a group
 * chat hands pieces of a request to two bots with team.delegate, pauses in team.wait, is woken with both answers and
 * writes one reply; every hand-off is in the activity log, each bot's run has its own spend, a helper's send still
 * waits for a person, loops and self-hand-offs are refused, Goal -> team proposes and makes a team in the current
 * space, the team map groups it by department, and "@Finance" goes to the department's lead.
 */
const env = inject("saas");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;

let A: Client;
let tenantA = "";
let llm: FakeAgentLlm;
let app: { db: Db; pool: pg.Pool };
let owner: pg.Client;
let server: http.Server;
let worker: BotWorker;
const stub = new StubGateway();
const id: Record<string, string> = {};
let slug = "";

/** Which bot a model request is for (the system prompt starts "You are <name>, ..."). */
const who = (body: any) => /^You are ([^,]+),/.exec(String(body.messages?.[0]?.content ?? ""))?.[1] ?? "";
const drain = async () => {
  for (let i = 0; i < 10 && (await worker.drain()) > 0; i++);
};
const runs = async (bot: string) =>
  openRunRows(
    app.db,
    (await owner.query("select * from bot_runs where bot_id = $1 order by created_at", [id[bot]])).rows,
  );

beforeAll(async () => {
  ({ c: A, tenantId: tenantA } = await newTenant(base, outbox, "ann@teams-a.example", "Teams A"));
  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_saas") });
  await owner.connect();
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
    gateway: new RoutinesGateway(app.db, stub),
    meter: new PgSpendMeter(app.db),
  });
  server = await broker.listen(0, "127.0.0.1");
  worker = new BotWorker({
    db: app.db,
    broker,
    sandbox: new InProcessSandbox(),
    brokerUrlForSandbox: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
  });
  const mk = async (name: string, more: Record<string, unknown>) =>
    (id[name] = (
      await A.json("POST", "/api/bots", { name, instructions: `You are the ${name} bot.`, ...more }, 201)
    ).bot.id);
  await mk("Lead", { department: "Finance", teamRole: "Lead", coordinator: true });
  await mk("Ledger", { department: "Finance", teamRole: "Bookkeeper", leadBotId: id.Lead });
  await mk("Chaser", { department: "Finance", leadBotId: id.Lead, scopes: { mail: "read_write" } });
  await mk("Outsider", {});
  slug = (await A.json("POST", "/api/bots/rooms", { title: "Month end", botIds: [id.Lead, id.Ledger, id.Chaser] }, 201))
    .room.slug;
});

afterAll(async () => {
  server?.close();
  await llm?.close();
  await owner?.end();
  await app?.pool.end();
});

describe("a coordinator and its team", () => {
  it("splits the request, waits for both answers and writes one reply", async () => {
    llm.script = (body) => {
      const me = who(body);
      const res = toolResults(body);
      if (me === "Lead") {
        if (!res.length)
          return {
            toolCalls: [
              { name: "team.delegate", args: { bot: "Ledger", instruction: "Add up March's invoices." } },
              { name: "team.delegate", args: { bot: "@chaser", instruction: "List who paid late in March." } },
            ],
          };
        if (res.length === 2) return { toolCalls: [{ name: "team.wait", args: {} }] };
        return { text: `Combined. ${res.at(-1)}` };
      }
      if (me === "Ledger") return { text: "March total is 4,200." };
      if (me === "Chaser") return { text: "Two customers paid late." };
      return { text: "?" };
    };
    const sent = await A.json("POST", `/api/bots/rooms/${slug}/messages`, { body: "@Lead close March please" }, 201);
    expect(sent.runs.map((r: any) => r.bot)).toEqual(["Lead"]);
    await drain();

    const [lead] = await runs("Lead");
    expect(lead.status).toBe("done");
    expect(lead.result).toContain("March total is 4,200.");
    expect(lead.result).toContain("Two customers paid late.");
    // It paused in team.wait while the two worked, and was woken with both answers in one tool result.
    const woke = llm.requests.filter((r) => who(r.body) === "Lead").at(-1)!.body;
    expect(toolResults(woke).at(-1)).toMatch(/Ledger \(done, \$[\d.]+\):\nMarch total is 4,200\./);
    for (const name of ["Ledger", "Chaser"]) {
      const [r] = await runs(name);
      expect(r).toMatchObject({
        status: "done",
        trigger: "delegate",
        room_id: lead.room_id,
        created_by: lead.created_by,
      });
      expect(Number(r.cost_usd)).toBeGreaterThan(0);
      expect(r.input).toContain("Lead (coordinating this request) hands you this");
    }
    const h = await owner.query(
      "select to_bot_id, status, depth, collected from team_handoffs where parent_run_id = $1 order by created_at",
      [lead.id],
    );
    expect(h.rows).toEqual([
      { to_bot_id: id.Ledger, status: "done", depth: 1, collected: true },
      { to_bot_id: id.Chaser, status: "done", depth: 1, collected: true },
    ]);
    const log = await owner.query(
      "select action, detail from activity_log where tenant_id = $1 and action like 'team.%' order by id",
      [tenantA],
    );
    expect(
      log.rows
        .filter((r) => r.action === "team.delegate")
        .map((r) => `${r.detail.from} -> ${r.detail.to}`)
        .sort(),
    ).toEqual(["Lead -> Chaser", "Lead -> Ledger"]);
    expect(log.rows.filter((r) => r.action === "team.handoff.done")).toHaveLength(2);
    // The group chat shows each bot's own answer and the combined one.
    const msgs = (await A.json("GET", `/api/bots/rooms/${slug}/messages`)).messages;
    const said = (n: string) =>
      msgs.filter((m: any) => m.authorName === n && m.authorType === "bot").map((m: any) => m.body);
    expect(said("Ledger")).toEqual(["March total is 4,200."]);
    expect(said("Chaser")).toEqual(["Two customers paid late."]);
    expect(said("Lead").at(-1)).toContain("Combined.");
  });

  it("refuses itself, bots outside its team and loops; a helper's send still waits for a person", async () => {
    // Ledger becomes a coordinator too: its team is the Finance department, which includes Lead.
    await A.json("PATCH", `/api/bots/${id.Ledger}`, { coordinator: true });
    llm.requests.length = 0;
    llm.script = (body) => {
      const me = who(body);
      const res = toolResults(body);
      if (me === "Lead") {
        if (!res.length)
          return {
            toolCalls: [
              { name: "team.delegate", args: { bot: "Lead", instruction: "x" } },
              { name: "team.delegate", args: { bot: "Outsider", instruction: "x" } },
              { name: "team.delegate", args: { bot: "Ledger", instruction: "Check the totals." } },
              { name: "team.delegate", args: { bot: "Chaser", instruction: "Email the late payers." } },
            ],
          };
        if (res.length === 4) return { toolCalls: [{ name: "team.wait", args: {} }] };
        return { text: `All done. ${res.at(-1)}` };
      }
      if (me === "Ledger") {
        if (!res.length) return { toolCalls: [{ name: "team.delegate", args: { bot: "Lead", instruction: "loop" } }] };
        return { text: `Totals checked. (${res.at(-1)})` };
      }
      if (me === "Chaser") {
        if (!res.length)
          return {
            toolCalls: [
              { name: "mail.send", args: { to: "late@client.example", subject: "Reminder", body: "Please pay." } },
            ],
          };
        return { text: "Reminder sent." };
      }
      return { text: "?" };
    };
    await A.json("POST", `/api/bots/rooms/${slug}/messages`, { body: "@Lead chase the late payers" }, 201);
    await drain();
    const leadReq = llm.requests.filter((r) => who(r.body) === "Lead");
    const firstResults = toolResults(leadReq[1]!.body);
    expect(firstResults[0]).toMatch(/cannot hand work to yourself/);
    expect(firstResults[1]).toMatch(/No bot called "Outsider" in your team/);
    expect(firstResults[2]).toMatch(/Handed to Ledger/);
    const ledgerReq = llm.requests.filter((r) => who(r.body) === "Ledger").at(-1)!.body;
    expect(toolResults(ledgerReq).at(-1)).toMatch(/already part of this request/);

    // Chaser's email waits for a person; so does Lead (it waits for Chaser).
    const lead = (await runs("Lead")).at(-1);
    expect(lead.status).toBe("waiting_approval");
    expect((await runs("Chaser")).at(-1).status).toBe("waiting_approval");
    const approvals = (await A.json("GET", "/api/bots/approvals")).approvals;
    const ap = approvals.find((a: any) => a.tool === "mail.send");
    expect(ap).toBeTruthy();
    expect(stub.calls.filter((c) => c.name === "mail.send")).toHaveLength(0);
    await A.json("POST", `/api/bots/approvals/${ap.id}`, { decision: "approve" });
    await drain();
    expect(stub.calls.filter((c) => c.name === "mail.send")).toHaveLength(1);
    const after = (await runs("Lead")).at(-1);
    expect(after.status).toBe("done");
    expect(after.result).toContain("Reminder sent.");
    expect(after.result).toContain("Totals checked.");
  });

  it("stopping the coordinator stops the work it handed out", async () => {
    llm.script = (body) => {
      const me = who(body);
      const res = toolResults(body);
      if (me === "Lead" && !res.length)
        return { toolCalls: [{ name: "team.delegate", args: { bot: "Chaser", instruction: "Email them again." } }] };
      if (me === "Lead") return { toolCalls: [{ name: "team.wait", args: {} }] };
      return { toolCalls: [{ name: "mail.send", args: { to: "late@client.example", subject: "Again", body: "Pay" } }] };
    };
    await A.json("POST", `/api/bots/rooms/${slug}/messages`, { body: "@Lead once more" }, 201);
    await drain();
    const lead = (await runs("Lead")).at(-1);
    const chaser = (await runs("Chaser")).at(-1);
    expect([lead.status, chaser.status]).toEqual(["waiting_approval", "waiting_approval"]);
    await A.json("POST", `/api/bots/runs/${lead.id}/stop`, {});
    expect((await runs("Chaser")).at(-1).status).toBe("stopped");
  });
});

describe("teams over HTTP", () => {
  it("rooms hold at most 10 bots; a bot cannot report to itself or in a circle", async () => {
    const many: string[] = [];
    for (let i = 0; i < 11; i++)
      many.push(
        (await A.json("POST", "/api/bots", { name: `Crowd ${i}`, instructions: "Be one of many." }, 201)).bot.id,
      );
    const r = await A.req("POST", "/api/bots/rooms", { title: "Crowd", botIds: many });
    expect(r.status).toBe(400);
    expect((await A.req("PATCH", `/api/bots/${id.Lead}`, { leadBotId: id.Lead })).status).toBe(400);
    expect((await A.req("PATCH", `/api/bots/${id.Lead}`, { leadBotId: id.Ledger })).status).toBe(400);
    for (const b of many) await A.req("DELETE", `/api/bots/${b}`);
  });

  it("@Finance in a room goes to the department's lead", async () => {
    const general = (await A.json("POST", "/api/bots/rooms", { title: "Everyone here" }, 201)).room.slug;
    llm.script = () => ({ text: "On it." });
    const sent = await A.json("POST", `/api/bots/rooms/${general}/messages`, { body: "@Finance what is open?" }, 201);
    expect(sent.runs.map((r: any) => r.bot)).toEqual(["Lead"]);
    await drain();
  });

  it("Goal -> team proposes a team, accepting makes it in the current space, and the map shows it", async () => {
    const { proposal } = await A.json("POST", "/api/teams/propose", {
      goal: "Answer customer complaints quickly and research what went wrong",
    });
    expect(proposal.lead.name).toBeTruthy();
    expect(proposal.members.length).toBeGreaterThanOrEqual(2);
    expect(proposal.members.length).toBeLessThanOrEqual(5);
    // Nothing is made before accepting.
    expect((await A.json("GET", "/api/bots")).bots.some((b: any) => b.name === proposal.lead.name)).toBe(false);
    proposal.department = "Care";
    proposal.lead.name = "Care Lead";
    const made = await A.json("POST", "/api/teams", proposal, 201);
    expect(made.botIds).toHaveLength(proposal.members.length + 1);
    const bots = (await A.json("GET", "/api/bots")).bots;
    const lead = bots.find((b: any) => b.name === "Care Lead");
    expect(lead).toMatchObject({ department: "Care", coordinator: true, leadBotId: null });
    for (const m of proposal.members)
      expect(bots.find((b: any) => b.name === m.name)).toMatchObject({ department: "Care", leadBotId: lead.id });
    const space = (await owner.query("select space_id from bots where id = $1", [lead.id])).rows[0].space_id;
    const general = (await owner.query("select id from spaces where tenant_id = $1 and kind = 'general'", [tenantA]))
      .rows[0].id;
    expect(space).toBe(general);
    const map = await A.json("GET", "/api/teams");
    const care = map.departments.find((d: any) => d.name === "Care");
    expect(care.lead.name).toBe("Care Lead");
    expect(care.bots).toHaveLength(proposal.members.length);
    expect(map.departments.find((d: any) => d.name === "Finance").lead.name).toBe("Lead");
    // Accepting the same names again is refused, all or nothing.
    expect((await A.req("POST", "/api/teams", proposal)).status).toBe(409);
    const log = await owner.query("select detail from activity_log where tenant_id = $1 and action = 'team.create'", [
      tenantA,
    ]);
    expect(log.rows[0].detail).toMatchObject({ department: "Care", lead: "Care Lead" });
    expect((await A.req("POST", "/api/teams/propose", { goal: "x" })).status).toBe(400);
  });
});
