import type http from "node:http";
import {
  BotBroker,
  BotWorker,
  ContactsGateway,
  createRun,
  decideApproval,
  InProcessSandbox,
  listContacts,
  normaliseBot,
  pendingApprovals,
  StubGateway,
} from "@inferazo/bots";
import { loadConfig } from "@inferazo/core";
import { bots, contacts, createDb, type Db, PgSpendMeter, withTenant } from "@inferazo/db";
import { eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type FakeAgentLlm, fn, startFakeAgentLlm, toolResults } from "./fake-agent-llm";
import { type Client, inviteLink, newTenant, signIn } from "./helpers";

/**
 * Contacts. Over HTTP on the hosted-trial server: add, change, find and delete people and companies; one contact per
 * address; CSV and mailbox imports that wait for an admin; the timeline tied to the address; the activity log; and
 * isolation between workspaces. Then bots on the real database with the real broker and a scripted model:
 * contacts.find reads, contacts.update always waits for a person and saves only once approved.
 */
const env = inject("saas");
const providers = inject("providers");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;

let A: Client; // owner of workspace A
let M: Client; // member of workspace A
let C: Client; // owner of workspace C

beforeAll(async () => {
  ({ c: A } = await newTenant(base, outbox, "olu@contacts-a.example", "Contacts A"));
  ({ c: C } = await newTenant(base, outbox, "cai@contacts-c.example", "Contacts C"));
  await A.json("POST", "/api/admin/invitations", { email: "mo@contacts-a.example", role: "member" }, 201);
  M = await signIn(base, outbox, "mo@contacts-a.example");
  await M.json("POST", "/api/invitations/accept", { id: inviteLink(outbox, "mo@contacts-a.example") });
});

describe("contacts over HTTP", () => {
  let ana = "";

  it("adds people and companies; one contact per address; anyone in the workspace finds and changes them", async () => {
    const r = await A.json(
      "POST",
      "/api/contacts",
      {
        name: "  Ana   Reyes ",
        email: " A.Reyes@Example.com ",
        phone: "+254 700 000 111",
        company: "Reyes Bakery",
        tags: ["Client", "client", "bakery"],
        notes: "Pays late, always polite.",
      },
      201,
    );
    ana = r.contact.id;
    expect(r.contact).toMatchObject({
      kind: "person",
      name: "Ana Reyes",
      email: "a.reyes@example.com",
      tags: ["client", "bakery"],
      source: "manual",
      canDelete: true,
    });
    await M.json("POST", "/api/contacts", { name: "Reyes Bakery", kind: "company", tags: ["client"] }, 201);
    // An address already listed is refused, whatever its case.
    const dup = await M.post("/api/contacts", { name: "Someone", email: "a.reyes@EXAMPLE.com" });
    expect(dup.status).toBe(400);
    expect((await dup.json()).error).toMatch(/Ana Reyes already has that address/);
    expect((await M.post("/api/contacts", { name: "x", email: "not an address" })).status).toBe(400);
    expect((await M.post("/api/contacts", {})).status).toBe(400);

    const all = await M.json("GET", "/api/contacts");
    expect(all.contacts.map((c: any) => c.name)).toEqual(["Ana Reyes", "Reyes Bakery"]);
    expect(all.tags).toEqual(["bakery", "client"]);
    expect(all.canApprove).toBe(false);
    expect((await M.json("GET", "/api/contacts?q=reyes 0700")).contacts).toEqual([]);
    expect((await M.json("GET", "/api/contacts?q=bakery ana")).contacts.map((c: any) => c.id)).toEqual([ana]);
    expect((await M.json("GET", "/api/contacts?tag=bakery")).contacts.map((c: any) => c.id)).toEqual([ana]);

    const ch = await M.json("PATCH", `/api/contacts/${ana}`, { phone: "+254 700 000 222", tags: ["client"] });
    expect(ch.contact).toMatchObject({ phone: "+254 700 000 222", tags: ["client"], canDelete: false });
    // Moving a contact onto another's address is refused.
    const k = await A.json("POST", "/api/contacts", { email: "k.lin@example.org" }, 201);
    expect(k.contact.name).toBe("K Lin");
    expect((await A.patch(`/api/contacts/${k.contact.id}`, { email: "a.reyes@example.com" })).status).toBe(400);
  });

  it("the timeline ties task cards and chats to the address; mail in a connected mailbox is looked up live", async () => {
    await A.json("POST", "/api/tasks", { title: "Chase invoice 4471", contactEmail: "a.reyes@example.com" }, 201);
    const d = await M.json("GET", `/api/contacts/${ana}`);
    expect(d.timeline.map((t: any) => [t.kind, t.title])).toEqual([["task", "Chase invoice 4471"]]);
    expect(d.timeline[0].href).toBe("/tasks");

    // No mailbox yet: nothing looked up.
    expect(await M.json("GET", `/api/contacts/${ana}/mail`)).toEqual({ emails: [], mailboxes: [], errors: [] });
    await fetch(`${providers}/__apps`, {
      method: "POST",
      body: JSON.stringify({ google: { clientId: "google-client-ct", clientSecret: "google-secret-ct" } }),
    });
    await A.json("PUT", "/api/connectors/apps", {
      provider: "google",
      clientId: "google-client-ct",
      clientSecret: "google-secret-ct",
    });
    const g = await A.json("POST", "/api/connectors", { kind: "gmail", name: "Front desk" }, 201);
    const state = new URL(g.authorizeUrl).searchParams.get("state");
    const back = await A.get(`/connectors/callback/google?code=good-code-1&state=${state}`);
    expect(back.status).toBeGreaterThanOrEqual(300);
    const mail = await M.json("GET", `/api/contacts/${ana}/mail`);
    expect(mail.mailboxes).toEqual(["Front desk"]);
    expect(mail.errors).toEqual([]);
    expect(mail.emails.map((e: any) => e.title)).toContain("Invoice 4471 still unpaid?");
    expect(mail.emails.every((e: any) => e.detail.startsWith("Front desk · from"))).toBe(true);
  });

  it("a member prepares a CSV import; nothing is added until an admin approves; known addresses are filled in", async () => {
    const csv = [
      "First Name,Last Name,E-mail Address,Mobile Phone,Organization,Labels,Notes",
      'Ana,Reyes,a.reyes@example.com,,"Reyes Bakery Ltd",vip,',
      'Ben,Okafor,ben@okafor.example,+234 800 000,"Okafor & Sons",supplier,"Delivers on Tuesdays"',
      "Cy,Bad,not-an-address,,,,",
      "Dee,Skip,dee@skip.example,,,,",
      "Ben,Again,BEN@okafor.example,,,extra,",
    ].join("\n");
    const r = await M.json("POST", "/api/contacts/imports", { source: "csv", filename: "google.csv", text: csv }, 201);
    expect(r.import).toMatchObject({ source: "csv", sourceLabel: "google.csv", status: "pending", rowCount: 3 });
    expect(r.skipped).toEqual([
      'Line 4: "not-an-address" is not an email address',
      "Line 6: ben@okafor.example is in the file twice; kept once",
    ]);
    expect((await M.json("GET", "/api/contacts")).contacts.some((c: any) => c.name === "Ben Okafor")).toBe(false);
    expect((await M.json("GET", "/api/contacts")).pendingImports).toBe(1);
    // Only an admin decides.
    expect((await M.post(`/api/contacts/imports/${r.import.id}`, { decision: "approve" })).status).toBe(403);
    const waiting = await A.json("GET", "/api/contacts/imports");
    expect(waiting.canApprove).toBe(true);
    expect(waiting.mailboxes.map((m: any) => m.name)).toEqual(["Front desk"]);
    expect(waiting.imports[0].rows.map((x: any) => x.email)).toEqual([
      "a.reyes@example.com",
      "ben@okafor.example",
      "dee@skip.example",
    ]);
    const ok = await A.json("POST", `/api/contacts/imports/${r.import.id}`, {
      decision: "approve",
      skip: ["dee@skip.example"],
    });
    expect(ok).toMatchObject({ status: "approved", added: 1, merged: 1 });
    expect((await A.post(`/api/contacts/imports/${r.import.id}`, { decision: "approve" })).status).toBe(409);
    const list = (await M.json("GET", "/api/contacts")).contacts;
    expect(list.find((c: any) => c.email === "ben@okafor.example")).toMatchObject({
      name: "Ben Okafor",
      phone: "+234 800 000",
      company: "Okafor & Sons",
      tags: ["supplier", "extra"],
      notes: "Delivers on Tuesdays",
      source: "csv",
    });
    // Ana kept her own company, got the new tag.
    expect(list.find((c: any) => c.id === ana)).toMatchObject({ company: "Reyes Bakery", tags: ["client", "vip"] });
    expect(list.some((c: any) => c.email === "dee@skip.example")).toBe(false);
    // Decided imports keep nobody's details.
    const after = (await M.json("GET", "/api/contacts/imports")).imports.find((i: any) => i.id === r.import.id);
    expect(after).toMatchObject({ status: "approved", added: 1, merged: 1, rows: [] });
  });

  it("imports who wrote to a connected mailbox, leaving robots and colleagues out; a rejected import adds nobody", async () => {
    const boxes = (await M.json("GET", "/api/contacts/imports")).mailboxes;
    const r = await M.json("POST", "/api/contacts/imports", { source: "mailbox", connectorId: boxes[0].id }, 201);
    expect(r.import).toMatchObject({ source: "mailbox", sourceLabel: "Front desk", status: "pending" });
    const emails = r.import.rows.map((x: any) => x.email);
    expect(emails).toEqual(expect.arrayContaining(["a.reyes@example.com", "k.lin@example.org", "m.osei@example.net"]));
    expect(
      (await M.post("/api/contacts/imports", { source: "mailbox", connectorId: crypto.randomUUID() })).status,
    ).toBe(404);
    expect((await M.post("/api/contacts/imports", { source: "carrier pigeon" })).status).toBe(400);
    const no = await A.json("POST", `/api/contacts/imports/${r.import.id}`, { decision: "reject" });
    expect(no).toMatchObject({ status: "rejected", added: 0 });
    expect((await M.json("GET", "/api/contacts")).contacts.some((c: any) => c.email === "m.osei@example.net")).toBe(
      false,
    );
  });

  it("only the person who added a contact, or an admin, deletes it; the log names changes, not notes", async () => {
    expect((await M.del(`/api/contacts/${ana}`)).status).toBe(403);
    const mine = (await M.json("POST", "/api/contacts", { name: "Mo's plumber", notes: "SECRET-CONTACT-NOTE" }, 201))
      .contact;
    await M.json("DELETE", `/api/contacts/${mine.id}`);
    const rows = (await A.json("GET", "/api/activity")).activity as any[];
    const actions = rows.map((r) => r.action);
    for (const a of [
      "contact.create",
      "contact.update",
      "contact.delete",
      "contact.import_request",
      "contact.import",
      "contact.import_reject",
    ])
      expect(actions, a).toContain(a);
    expect(JSON.stringify(rows)).not.toContain("SECRET-CONTACT-NOTE");
  });

  it("each space has its own contacts and task board; an address is unique within a space", async () => {
    const general = (await A.json("GET", "/api/spaces")).current as string;
    const own = (await A.json("POST", "/api/spaces", { name: "Olu's own", kind: "private" }, 201)).id as string;
    await A.json("POST", "/api/spaces/current", { spaceId: own });
    expect((await A.json("GET", "/api/contacts")).contacts).toEqual([]);
    expect((await A.json("GET", "/api/tasks")).tasks).toEqual([]);
    const mine = await A.json("POST", "/api/contacts", { name: "Ana (mine)", email: "a.reyes@example.com" }, 201);
    expect((await A.get(`/api/contacts/${ana}`)).status).toBe(404);
    await A.json("POST", "/api/spaces/current", { spaceId: general });
    expect((await A.get(`/api/contacts/${mine.contact.id}`)).status).toBe(404);
    expect((await M.json("GET", "/api/contacts")).contacts.some((c: any) => c.name === "Ana (mine)")).toBe(false);
  });

  it("another workspace sees none of it", async () => {
    expect((await C.json("GET", "/api/contacts")).contacts).toEqual([]);
    expect((await C.get(`/api/contacts/${ana}`)).status).toBe(404);
    expect((await C.get(`/api/contacts/${ana}/mail`)).status).toBe(404);
    expect((await C.patch(`/api/contacts/${ana}`, { name: "taken" })).status).toBe(404);
    expect((await C.del(`/api/contacts/${ana}`)).status).toBe(404);
    const imports = (await A.json("GET", "/api/contacts/imports")).imports;
    expect((await C.post(`/api/contacts/imports/${imports[0].id}`, { decision: "approve" })).status).toBe(404);
    expect((await C.json("GET", "/api/contacts/imports")).imports).toEqual([]);
    expect((await new (A.constructor as any)(base).get("/api/contacts")).status).toBe(401);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Bots and contacts
// ---------------------------------------------------------------------------------------------------------------
describe("bots and contacts", () => {
  const TA = "tenant-a-contacts";
  const TB = "tenant-b-contacts";
  const U = "user-contacts-a";
  let app: { db: Db; pool: pg.Pool };
  let owner: pg.Client;
  let llm: FakeAgentLlm;
  let server: http.Server;
  let worker: BotWorker;

  async function newBot(tenantId: string, name = "Desk") {
    const b = normaliseBot({
      name,
      instructions: "Keep the contacts tidy.",
      scopes: { contacts: "read_write" },
    } as any);
    const [row] = await withTenant(app.db, tenantId, (tx) =>
      tx
        .insert(bots)
        .values({ id: crypto.randomUUID(), tenantId, createdBy: U, ...b } as any)
        .returning(),
    );
    return row!;
  }
  const list = (tenantId: string) => withTenant(app.db, tenantId, (tx) => listContacts(tx, tenantId));

  beforeAll(async () => {
    owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_unit") });
    await owner.connect();
    for (const t of [TA, TB]) {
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
       values ($1, 'Ada', 'ada@contacts.example', true, now(), now()) on conflict do nothing`,
      [U],
    );
    await owner.query(
      "insert into member (id, organization_id, user_id, role, created_at) values ($1, $2, $3, 'owner', now()) on conflict do nothing",
      [`m-${U}`, TA, U],
    );
    app = createDb(T.appUrl("iz_unit"), 6);
    await withTenant(app.db, TA, (tx) =>
      tx.insert(contacts).values({
        id: crypto.randomUUID(),
        tenantId: TA,
        name: "Ana Reyes",
        email: "a.reyes@example.com",
        notes: "Pays late.",
        createdBy: U,
        createdByLabel: "Ada",
      }),
    );
    llm = await startFakeAgentLlm();
    const cfg = {
      ...loadConfig(),
      mode: "onprem" as const,
      localModel: { baseUrl: `${llm.url}/v1`, model: "local-qwen" },
    };
    const broker = new BotBroker({
      db: app.db,
      config: cfg,
      gateway: new ContactsGateway(app.db, new StubGateway()),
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
    await owner?.end();
    await app?.pool.end();
  });

  it("a bot finds a contact at once; its change waits in Approvals and is saved only when a person approves", async () => {
    const bot = await newBot(TA);
    llm.script = (body) => {
      const n = toolResults(body).length;
      if (n === 0) return { toolCalls: [{ name: "contacts.find", args: { query: "reyes" } }] };
      if (n === 1)
        return {
          toolCalls: [
            {
              name: "contacts.update",
              args: { email: "a.reyes@example.com", phone: "+254 711 222 333", add_tags: ["vip"], note: "Paid 4471." },
            },
          ],
        };
      return { text: "Asked to save Ana's new phone number." };
    };
    llm.requests.length = 0;
    const run = await withTenant(app.db, TA, (tx) =>
      createRun(tx, TA, {
        botId: bot.id,
        trigger: "manual",
        input: "Ana's new number is +254 711 222 333",
        createdBy: U,
      }),
    );
    await worker.drain();
    expect(llm.requests[0].body.tools.map((x: any) => x.function.name)).toEqual(
      expect.arrayContaining([fn("contacts.find"), fn("contacts.update")]),
    );
    expect(toolResults(llm.requests[1].body)[0]).toContain("a.reyes@example.com");
    const [ap] = (await withTenant(app.db, TA, (tx) => pendingApprovals(tx, TA))).filter((a) => a.runId === run.id);
    expect(ap).toMatchObject({ tool: "contacts.update", effect: "submit" });
    expect(JSON.stringify(ap)).toContain("Change the contact Ana Reyes (a.reyes@example.com): phone +254 711 222 333");
    expect((await list(TA))[0]).toMatchObject({ phone: null, tags: [] });
    await withTenant(app.db, TA, (tx) => decideApproval(tx, TA, ap!.id, "approve", { id: U, email: "ada@x" }));
    await worker.drain();
    const [after] = await list(TA);
    expect(after).toMatchObject({ phone: "+254 711 222 333", tags: ["vip"] });
    expect(after!.notes).toMatch(/^Pays late\.\n\n\d+ \w+, Desk: Paid 4471\.$/);
  });

  it("a bot adds a new address as a contact; another workspace's bot finds and changes nothing", async () => {
    const bot = await newBot(TA, "Adder");
    const gw = new ContactsGateway(app.db, new StubGateway());
    const ctx = (tenantId: string, botId: string) => ({ tenantId, botId, runId: "run-x", actor: `bot:${botId}` });
    const r = await gw.callTool(ctx(TA, bot.id), "contacts.update", { email: "Ben@Okafor.example", company: "Okafor" });
    expect(r.content).toMatch(/^Added Ben \(ben@okafor\.example\) to the contacts/);
    expect((await list(TA)).find((c) => c.email === "ben@okafor.example")).toMatchObject({
      company: "Okafor",
      source: "bot",
      createdBy: `bot:${bot.id}`,
      createdByLabel: "Adder",
    });
    expect((await gw.callTool(ctx(TA, bot.id), "contacts.update", { email: "ben@okafor.example" })).content).toBe(
      "Say what to change",
    );
    const other = await newBot(TB);
    expect((await gw.callTool(ctx(TB, other.id), "contacts.find", { query: "reyes" })).content).toBe(
      "No contact matches.",
    );
    const id = (await list(TA))[0]!.id;
    expect(await gw.callTool(ctx(TB, other.id), "contacts.update", { id, name: "taken" })).toMatchObject({
      isError: true,
      content: "No contact has that id.",
    });
    expect(await list(TB)).toEqual([]);
    expect((await gw.listTools(TA)).map((t) => t.name).slice(0, 2)).toEqual(["contacts.find", "contacts.update"]);
    // RLS: without a tenant setting no row is visible.
    expect((await app.pool.query("select count(*)::int as n from contacts")).rows[0].n).toBe(0);
    const [raw] = await withTenant(app.db, TB, (tx) => tx.select().from(contacts).where(eq(contacts.id, id)));
    expect(raw).toBeUndefined();
  });
});
