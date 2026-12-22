import type http from "node:http";
import { BotBroker, BotWorker, InProcessSandbox, RoutinesGateway, StubGateway } from "@inferazo/bots";
import { loadConfig } from "@inferazo/core";
import { createDb, type Db, PgSpendMeter } from "@inferazo/db";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type FakeAgentLlm, fn, startFakeAgentLlm, toolResults } from "./fake-agent-llm";
import { type Client, newTenant, signIn } from "./helpers";

/**
 * Secure in-chat forms over HTTP (saas, two workspaces), with an in-process worker on the same database: a bot asks
 * for an account number and a 2-step code with form.request; the person fills the card; the values reach the tool
 * call (the stub gateway sees them) and never the model (every request the fake model received is checked), the
 * conversation, the step log, the activity log or any route. Each value works once; leftovers are wiped.
 */
const env = inject("saas");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;
const ACCOUNT = "ACCT-77-5521-9043";
const CODE = "481516";

let A: Client;
let B: Client;
let kim: Client;
let tenantA = "";
let llm: FakeAgentLlm;
let app: { db: Db; pool: pg.Pool };
let owner: pg.Client;
let server: http.Server;
let worker: BotWorker;
const stub = new StubGateway();
let botId = "";
let slug = "";

beforeAll(async () => {
  ({ c: A, tenantId: tenantA } = await newTenant(base, outbox, "ann@forms-a.example", "Forms A"));
  ({ c: B } = await newTenant(base, outbox, "bob@forms-b.example", "Forms B"));
  await A.json("POST", "/api/admin/invitations", { email: "kim@forms-a.example", role: "member" }, 201);
  kim = await signIn(base, outbox, "kim@forms-a.example");
  const inv = (await A.json("GET", "/api/admin/members")).invitations.find(
    (i: any) => i.email === "kim@forms-a.example",
  );
  await kim.json("POST", "/api/invitations/accept", { id: inv.id });

  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_saas") });
  await owner.connect();
  llm = await startFakeAgentLlm();
  app = createDb(env.DATABASE_URL as string, 4);
  const broker = new BotBroker({
    db: app.db,
    config: {
      ...loadConfig(),
      // the web app's: the broker opens the values the web app sealed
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
  botId = (
    await A.json(
      "POST",
      "/api/bots",
      { name: "Portal Bot", instructions: "Help with the client portal.", scopes: { mail: "read_write" } },
      201,
    )
  ).bot.id;
  slug = (await A.json("GET", `/api/bots/${botId}/dm`)).room.slug;
});

afterAll(async () => {
  server?.close();
  await llm?.close();
  await owner?.end();
  await app?.pool.end();
});

const FORM_ARGS = {
  title: "Look up your invoice on the portal",
  fields: [
    { key: "acct", label: "Account number", kind: "secret", why: "to find your invoice" },
    { key: "code", label: "6-digit code from your phone", kind: "code" },
  ],
};

describe("secure forms in a bot conversation", () => {
  let formId = "";

  it("form.request pauses the run and shows a card; nobody else can see or fill it", async () => {
    llm.script = (body) => {
      const results = toolResults(body);
      if (results.length === 0) return { toolCalls: [{ name: "form.request", args: FORM_ARGS }] };
      const last = results.at(-1)!;
      if (last.includes("filled the form"))
        return {
          toolCalls: [
            {
              name: "mail.draft",
              args: {
                to: "portal@client.example",
                subject: "Invoice",
                body: "Account {{form:acct}}, code {{form:code}}",
              },
            },
          ],
        };
      if (last.includes("Draft saved") && results.length === 2)
        // A second use of the same value is refused: each one works once.
        return {
          toolCalls: [
            { name: "mail.draft", args: { to: "x@client.example", subject: "Again", body: "{{form:acct}}" } },
          ],
        };
      return { text: "I saved the draft for you." };
    };
    await A.json("POST", `/api/bots/rooms/${slug}/messages`, { body: "Find my invoice on the portal" }, 201);
    await worker.drain();
    const r = await A.json("GET", `/api/bots/rooms/${slug}/messages`);
    const ask = r.messages.find((m: any) => m.formId);
    expect(ask).toMatchObject({ authorType: "bot", body: expect.stringContaining("secure form") });
    formId = ask.formId;
    expect(r.forms).toEqual([
      expect.objectContaining({
        id: formId,
        source: "bot",
        status: "pending",
        canFill: true,
        title: FORM_ARGS.title,
        fields: [
          { key: "acct", label: "Account number", kind: "secret", why: "to find your invoice" },
          { key: "code", label: "6-digit code from your phone", kind: "code" },
        ],
      }),
    ]);
    const run = (await owner.query("select status from bot_runs where bot_id = $1", [botId])).rows[0];
    expect(run.status).toBe("waiting_approval");
    expect((await A.json("GET", "/api/forms")).forms.map((f: any) => f.id)).toEqual([formId]);
    // A member who did not ask, and another workspace: not theirs.
    expect((await kim.json("GET", "/api/forms")).forms).toEqual([]);
    expect(
      (await kim.req("POST", `/api/forms/${formId}`, { action: "fill", values: { acct: "x", code: "1234" } })).status,
    ).toBe(403);
    expect(
      (await B.req("POST", `/api/forms/${formId}`, { action: "fill", values: { acct: "x", code: "1234" } })).status,
    ).toBe(404);
    expect(
      (await A.req("POST", `/api/forms/${formId}`, { action: "fill", values: { acct: ACCOUNT, code: "" } })).status,
    ).toBe(400);
  });

  it("filling it gives the values to the tool call only: never the model, the chat, the logs or a route", async () => {
    expect(
      await A.json("POST", `/api/forms/${formId}`, { action: "fill", values: { acct: ACCOUNT, code: CODE } }),
    ).toEqual({ status: "filled" });
    expect(
      (await A.req("POST", `/api/forms/${formId}`, { action: "fill", values: { acct: ACCOUNT, code: CODE } })).status,
    ).toBe(409);
    await worker.drain();

    // The tool got the real values, once.
    const drafts = stub.ran("mail.draft").filter((c) => c.ctx.tenantId === tenantA);
    expect(drafts[0]!.args.body).toBe(`Account ${ACCOUNT}, code ${CODE}`);
    expect(drafts[0]!.ctx.hidden?.sort()).toEqual([ACCOUNT, CODE].sort());
    expect(drafts).toHaveLength(1); // the second call was refused before it reached the gateway

    // The model: told the placeholders, never the values, in any request it received.
    const seen = JSON.stringify(llm.requests);
    expect(seen).toContain("{{form:acct}}");
    expect(seen).toContain("The person filled the form");
    expect(seen).toContain("No form value for {{form:acct}}");
    expect(seen).not.toContain(ACCOUNT);
    expect(seen).not.toContain(CODE);

    // Conversation, step log, run transcript, activity log, form row, routes.
    const msgs = await A.req("GET", `/api/bots/rooms/${slug}/messages`);
    const msgsText = await msgs.text();
    expect(msgsText).toContain("filled the secure form (2 fields)");
    const steps = (await owner.query("select args, detail from bot_steps where bot_id = $1", [botId])).rows;
    // The step log is encrypted at rest (e1:…), so read the placeholder back through the app, which decrypts.
    const runs = (await owner.query("select id, messages, status from bot_runs where bot_id = $1", [botId])).rows;
    const runView = await (await A.req("GET", `/api/bots/runs/${runs[0].id}`)).text();
    expect(runView).toContain("{{form:acct}}");
    expect(runs[0].status).toBe("done");
    const acts = (await owner.query("select action, detail from activity_log where tenant_id = $1", [tenantA])).rows;
    expect(acts.find((a) => a.action === "form.filled")?.detail).toEqual({ what: "form filled: 2 fields", fields: 2 });
    expect(acts.map((a) => a.action)).toContain("form.request");
    const calls = (await owner.query("select * from gateway_calls where tenant_id = $1", [tenantA])).rows;
    const row = (await owner.query("select * from form_requests where id = $1", [formId])).rows[0];
    expect(row).toMatchObject({ status: "used", values_enc: null });
    const activityRoute = await (await A.req("GET", "/api/activity?limit=500")).text();
    const everywhere = [msgsText, runView, JSON.stringify({ steps, runs, acts, calls, row }), activityRoute].join("\n");
    expect(everywhere).not.toContain(ACCOUNT);
    expect(everywhere).not.toContain(CODE);
  });

  it("saying no tells the bot; values left after 10 minutes are wiped", async () => {
    llm.script = (body) =>
      toolResults(body).length === 0
        ? { toolCalls: [{ name: "form.request", args: { title: "PIN", fields: [{ label: "PIN", kind: "secret" }] } }] }
        : { text: "Understood, I will not use it." };
    await A.json("POST", `/api/bots/rooms/${slug}/messages`, { body: "Pay the invoice" }, 201);
    await worker.drain();
    const pending = (await A.json("GET", "/api/forms")).forms;
    expect(pending).toHaveLength(1);
    expect(await A.json("POST", `/api/forms/${pending[0].id}`, { action: "cancel" })).toEqual({ status: "cancelled" });
    await worker.drain();
    expect(toolResults(llm.requests.at(-1)!.body).at(-1)).toContain("said no to the form");

    // A filled form nobody used: wiped by the worker's sweep once its 10 minutes are over.
    await owner.query(
      `insert into form_requests (id, tenant_id, source, title, fields, status, values_enc, expires_at)
       values ('f-old', $1, 'bot', 'Old', '[]', 'filled', 'v1:x:y:z', now() - interval '1 minute')`,
      [tenantA],
    );
    await worker.sweep();
    expect((await owner.query("select status, values_enc from form_requests where id = 'f-old'")).rows[0]).toEqual({
      status: "expired",
      values_enc: null,
    });
  });

  it("the tool is offered to every bot with its rules", async () => {
    const tools = llm.requests.at(-1)!.body.tools.map((t: any) => t.function.name);
    expect(tools).toContain(fn("form.request"));
  });
});
