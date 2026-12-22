import type http from "node:http";
import {
  BotBroker,
  BotWorker,
  createTask,
  decideApproval,
  InProcessSandbox,
  listTasks,
  normaliseBot,
  pendingApprovals,
  StubGateway,
  TasksGateway,
} from "@inferazo/bots";
import { loadConfig } from "@inferazo/core";
import { activityLog, bots, createDb, type Db, PgSpendMeter, tasks, withTenant } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type FakeAgentLlm, fn, lastUser, startFakeAgentLlm, toolResults } from "./fake-agent-llm";
import { type Client, inviteLink, newTenant, signIn } from "./helpers";

/**
 * The task board. Over HTTP on the hosted-trial server: add, change, move and order cards, owners (members and bots
 * of this workspace only), links, who may delete, the activity log, and isolation between workspaces. Then bots on
 * the real database with the real broker, pi's loop and a scripted model: a card given to a bot is worked by a run
 * and moved by the bot's tasks.update; a run that ends without moving it moves it; a bot whose writes wait for a
 * person leaves the card in Waiting until someone approves; another workspace's bot sees none of it.
 */
const env = inject("saas");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;

let A: Client; // owner of workspace A
let M: Client; // member of workspace A
let C: Client; // owner of workspace C

beforeAll(async () => {
  ({ c: A } = await newTenant(base, outbox, "tess@tasks-a.example", "Tasks A"));
  ({ c: C } = await newTenant(base, outbox, "cy@tasks-c.example", "Tasks C"));
  await A.json("POST", "/api/admin/invitations", { email: "mel@tasks-a.example", role: "member" }, 201);
  M = await signIn(base, outbox, "mel@tasks-a.example");
  await M.json("POST", "/api/invitations/accept", { id: inviteLink(outbox, "mel@tasks-a.example") });
});

describe("task board over HTTP", () => {
  let first = "";
  let second = "";
  const startedRuns: string[] = [];

  // No worker runs in this block, so the runs the cards started stay queued in the shared test database; stop them,
  // or another file's BotWorker.drain() (it takes every queued run) would work them with its own scripted model.
  afterAll(async () => {
    for (const id of startedRuns) await A.json("POST", `/api/bots/runs/${id}/stop`);
  });

  it("adds cards at the end of To do; anyone in the workspace sees and changes them", async () => {
    const b0 = await A.json("GET", "/api/tasks");
    expect(b0.tasks).toEqual([]);
    expect(b0.people.map((p: any) => p.email).sort()).toEqual(["mel@tasks-a.example", "tess@tasks-a.example"]);
    const me = b0.me as string;
    const r1 = await A.json(
      "POST",
      "/api/tasks",
      {
        title: "  Chase   invoice 4471 ",
        notes: "Ana asked twice.",
        dueOn: "2026-12-31",
        owner: { type: "person", id: me },
        links: ["/pages/p1", { href: `${base}/ask?chat=c1`, label: "Lease questions" }, "https://example.com/x"],
        contactEmail: "Ana@Example.com",
      },
      201,
    );
    first = r1.task.id;
    expect(r1.task).toMatchObject({
      title: "Chase invoice 4471",
      status: "todo",
      position: 0,
      ownerType: "person",
      ownerId: me,
      dueOn: "2026-12-31",
      contactEmail: "ana@example.com",
      canDelete: true,
      run: null,
    });
    expect(r1.task.links).toEqual([
      { kind: "page", href: "/pages/p1", label: "Page" },
      { kind: "chat", href: "/ask?chat=c1", label: "Lease questions" },
      { kind: "web", href: "https://example.com/x", label: "example.com" },
    ]);
    const r2 = await M.json("POST", "/api/tasks", { title: "Draft the renewal" }, 201);
    second = r2.task.id;
    expect(r2.task).toMatchObject({ position: 1, ownerType: null, createdByLabel: "mel" }); // personName: no name set, so the email's local part
    // The member changes the owner's card.
    const p = await M.json("PATCH", `/api/tasks/${first}`, { notes: "Called; she will pay Friday.", dueOn: null });
    expect(p.task).toMatchObject({ notes: "Called; she will pay Friday.", dueOn: null, title: "Chase invoice 4471" });
  });

  it("moves cards between columns and orders them inside one", async () => {
    const third = (await A.json("POST", "/api/tasks", { title: "Third" }, 201)).task.id;
    // Third to the top of To do.
    await A.json("PATCH", `/api/tasks/${third}`, { status: "todo", index: 0 });
    let b = await A.json("GET", "/api/tasks");
    expect(b.tasks.filter((t: any) => t.status === "todo").map((t: any) => t.id)).toEqual([third, first, second]);
    // First to Done; it leaves To do and gets a finished time.
    const d = await A.json("PATCH", `/api/tasks/${first}`, { status: "done" });
    expect(d.task.status).toBe("done");
    expect(d.task.doneAt).toBeTruthy();
    // Second into Waiting, then back above Third.
    await A.json("PATCH", `/api/tasks/${second}`, { status: "waiting" });
    await A.json("PATCH", `/api/tasks/${second}`, { status: "todo", index: 0 });
    b = await A.json("GET", "/api/tasks");
    expect(b.tasks.filter((t: any) => t.status === "todo").map((t: any) => t.id)).toEqual([second, third]);
    expect(b.tasks.find((t: any) => t.id === first)).toMatchObject({ status: "done" });
    expect((await A.json("PATCH", `/api/tasks/${first}`, { status: "todo" })).task.doneAt).toBeNull();
  });

  it("refuses what is not a card: no title, a bad day, a script link, an owner from elsewhere", async () => {
    for (const body of [
      { title: " " },
      { title: "x", dueOn: "2026-02-30" },
      { title: "x", status: "blocked" },
      { title: "x", links: ["javascript:alert(1)"] },
      { title: "x", links: ["//evil.example/x"] },
      { title: "x", owner: { type: "person", id: "nobody-here" } },
      { title: "x", owner: { type: "bot", id: "no-such-bot" } },
      { title: "x", contactEmail: "nope" },
    ]) {
      const r = await A.post("/api/tasks", body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    // Someone from another workspace cannot own a card here.
    const other = (await C.json("GET", "/api/tasks")).me;
    expect((await A.post("/api/tasks", { title: "x", owner: { type: "person", id: other } })).status).toBe(400);
    expect((await A.patch(`/api/tasks/${first}`, { owner: { type: "person", id: other } })).status).toBe(400);
  });

  it("a card given to a bot starts a run and goes to Doing", async () => {
    const bot = (
      await A.json("POST", "/api/bots", { name: "Board Bot", instructions: "Work the cards you are given." }, 201)
    ).bot;
    expect(bot.scopes.tasks).toBe("read_write");
    const tools = (await A.json("GET", "/api/bots")).tools.map((t: any) => t.name);
    expect(tools).toEqual(expect.arrayContaining(["tasks.list", "tasks.create", "tasks.update"]));
    const r = await A.json("POST", "/api/tasks", { title: "Weekly figures", owner: { type: "bot", id: bot.id } }, 201);
    expect(r.task).toMatchObject({ status: "doing", ownerType: "bot", ownerLabel: "Board Bot" });
    expect(r.task.run.id).toBeTruthy();
    startedRuns.push(r.task.run.id);
    const run = await A.json("GET", `/api/bots/runs/${r.task.run.id}`);
    expect(run.run.trigger).toBe("task");
    expect(run.run.input).toContain("Task: Weekly figures");
    expect(run.run.input).toContain(`Task id: ${r.task.id}`);
    // While that run is going the card cannot be started a second time.
    if (["queued", "running", "waiting_approval"].includes(run.run.status))
      expect((await A.post(`/api/tasks/${r.task.id}/start`)).status).toBe(409);
    // A card that is not a bot's cannot be started.
    expect((await A.post(`/api/tasks/${second}/start`)).status).toBe(400);
    // Handing an existing To do card to the bot starts it too.
    const h = await M.json("PATCH", `/api/tasks/${second}`, { owner: { type: "bot", id: bot.id } });
    expect(h.task).toMatchObject({ status: "doing", ownerLabel: "Board Bot" });
    expect(h.task.run.id).not.toBe(r.task.run.id);
    startedRuns.push(h.task.run.id);
  });

  it("bot sharing holds on the board: a person who may not use a bot cannot hand it a card", async () => {
    const b = await A.json("GET", "/api/tasks");
    const bot = b.bots.find((x: any) => x.name === "Board Bot");
    await A.json("PATCH", `/api/bots/${bot.id}`, { access: { mode: "selected", userIds: [b.me] } });
    expect((await M.json("GET", "/api/tasks")).bots).toEqual([]);
    const r = await M.post("/api/tasks", { title: "Not for Mel", owner: { type: "bot", id: bot.id } });
    expect(r.status).toBe(403);
    expect((await M.json("GET", "/api/tasks")).tasks.some((t: any) => t.title === "Not for Mel")).toBe(false);
    // The admin still can.
    const ok = await A.json("POST", "/api/tasks", { title: "For the owner", owner: { type: "bot", id: bot.id } }, 201);
    expect(ok.task.status).toBe("doing");
    startedRuns.push(ok.task.run.id);
    await A.json("PATCH", `/api/bots/${bot.id}`, { access: { mode: "everyone" } });
  });

  it("only the person who added a card, or an admin, deletes it; the log names what changed, not the notes", async () => {
    expect((await M.del(`/api/tasks/${first}`)).status).toBe(403);
    const mine = (await M.json("POST", "/api/tasks", { title: "Mel's own", notes: "SECRET-NOTE-TEXT" }, 201)).task;
    expect(mine.canDelete).toBe(true);
    await M.json("DELETE", `/api/tasks/${mine.id}`);
    await A.json("DELETE", `/api/tasks/${first}`);
    expect((await A.del(`/api/tasks/${first}`)).status).toBe(404);
    const rows = (await A.json("GET", "/api/activity")).activity as any[];
    const actions = rows.map((r) => r.action);
    for (const a of ["task.create", "task.update", "task.delete", "task.run"]) expect(actions, a).toContain(a);
    expect(JSON.stringify(rows)).not.toContain("SECRET-NOTE-TEXT");
  });

  it("another workspace sees none of it", async () => {
    expect((await C.json("GET", "/api/tasks")).tasks).toEqual([]);
    expect((await C.patch(`/api/tasks/${second}`, { title: "taken" })).status).toBe(404);
    expect((await C.del(`/api/tasks/${second}`)).status).toBe(404);
    expect((await C.post(`/api/tasks/${second}/start`)).status).toBe(404);
    expect((await A.json("GET", "/api/tasks")).tasks.find((t: any) => t.id === second).title).toBe("Draft the renewal");
    expect((await new (A.constructor as any)(base).get("/api/tasks")).status).toBe(401);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Bots working cards
// ---------------------------------------------------------------------------------------------------------------
describe("bots and the task board", () => {
  const TA = "tenant-a-tasks";
  const TB = "tenant-b-tasks";
  const U = "user-tasks-a";
  let app: { db: Db; pool: pg.Pool };
  let owner: pg.Client;
  let llm: FakeAgentLlm;
  let server: http.Server;
  let worker: BotWorker;

  async function newBot(tenantId: string, over: Record<string, unknown> = {}) {
    const b = normaliseBot({
      name: `Bot ${Math.random().toString(36).slice(2, 7)}`,
      instructions: "Work the cards you are given.",
      scopes: { tasks: "read_write" },
      ...over,
    } as any);
    const [row] = await withTenant(app.db, tenantId, (tx) =>
      tx
        .insert(bots)
        .values({ id: crypto.randomUUID(), tenantId, createdBy: U, ...b } as any)
        .returning(),
    );
    return row!;
  }
  const person = { kind: "person" as const, id: U, label: "ada@tasks.example" };
  const board = (tenantId: string) => withTenant(app.db, tenantId, (tx) => listTasks(tx, tenantId));
  const cardOf = async (tenantId: string, id: string) => (await board(tenantId)).find((t) => t.id === id)!;
  async function give(botId: string, botName: string, title: string, notes = "") {
    return withTenant(app.db, TA, (tx) =>
      createTask(tx, TA, person, { title, notes, owner: { ownerType: "bot", ownerId: botId, ownerLabel: botName } }),
    );
  }
  const taskId = (body: any) => /Task id: (\S+)/.exec(lastUser(body))?.[1] ?? "";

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
       values ($1, 'Ada', 'ada@tasks.example', true, now(), now()) on conflict do nothing`,
      [U],
    );
    await owner.query(
      "insert into member (id, organization_id, user_id, role, created_at) values ($1, $2, $3, 'owner', now()) on conflict do nothing",
      [`m-${U}`, TA, U],
    );
    app = createDb(T.appUrl("iz_unit"), 6);
    llm = await startFakeAgentLlm();
    const cfg = {
      ...loadConfig(),
      mode: "onprem" as const,
      localModel: { baseUrl: `${llm.url}/v1`, model: "local-qwen" },
    };
    const broker = new BotBroker({
      db: app.db,
      config: cfg,
      gateway: new TasksGateway(app.db, new StubGateway()),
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

  it("a bot works the card it was given and moves it to Done with a note", async () => {
    const bot = await newBot(TA, { name: "Kimi" });
    llm.script = (body) =>
      toolResults(body).length === 0
        ? {
            toolCalls: [
              { name: "tasks.update", args: { id: taskId(body), status: "done", note: "Sent the reminder to Ana." } },
            ],
          }
        : { text: "Sent the reminder to Ana." };
    const t = await give(bot.id, bot.name, "Chase invoice 4471", "Ana asked twice.");
    expect(t).toMatchObject({ status: "doing", runSeen: "queued" });
    expect(t.runId).toBeTruthy();
    llm.requests.length = 0;
    await worker.drain();
    // The model was given the card as its instruction and offered the three tools.
    expect(lastUser(llm.requests[0].body)).toContain("Task: Chase invoice 4471");
    expect(llm.requests[0].body.tools.map((x: any) => x.function.name)).toEqual(
      expect.arrayContaining([fn("tasks.list"), fn("tasks.create"), fn("tasks.update")]),
    );
    const after = await cardOf(TA, t.id);
    expect(after.status).toBe("done");
    expect(after.doneAt).toBeTruthy();
    expect(after.notes).toMatch(/^Ana asked twice\.\n\n\d+ \w+, Kimi: Sent the reminder to Ana\.$/);
    const acts = await withTenant(app.db, TA, (tx) =>
      tx
        .select()
        .from(activityLog)
        .where(and(eq(activityLog.tenantId, TA), eq(activityLog.targetId, t.id))),
    );
    expect(acts.map((a) => a.action).sort()).toEqual(["task.create", "task.run", "task.update"]);
    const upd = acts.find((a) => a.action === "task.update")!;
    expect(upd.actorEmail).toBe(`bot:${bot.id}`);
    expect(upd.detail).toMatchObject({ by: "bot", status: "done", runId: t.runId });
    expect(JSON.stringify(acts)).not.toContain("Ana asked twice");
  });

  it("a run that ends without moving the card moves it: done to Done, a bot that says it needs a person stays in Waiting", async () => {
    const bot = await newBot(TA);
    llm.script = () => ({ text: "All done." });
    const t = await give(bot.id, bot.name, "Tidy the shared folder");
    await worker.drain();
    expect((await cardOf(TA, t.id)).status).toBe("done");

    llm.script = (body) =>
      toolResults(body).length === 0
        ? {
            toolCalls: [{ name: "tasks.update", args: { id: taskId(body), status: "waiting", note: "Which folder?" } }],
          }
        : { text: "Which folder?" };
    const w = await give(bot.id, bot.name, "Archive last year");
    await worker.drain();
    const after = await cardOf(TA, w.id);
    expect(after).toMatchObject({ status: "waiting", runSeen: "final" });
    expect(after.notes).toContain("Which folder?");
  });

  it("a bot whose writes wait for a person leaves the card in Waiting until someone approves", async () => {
    const bot = await newBot(TA, { approvalEffects: ["write"] });
    llm.script = (body) =>
      toolResults(body).length === 0
        ? { toolCalls: [{ name: "tasks.update", args: { id: taskId(body), status: "done", note: "Filed." } }] }
        : { text: "Filed." };
    const t = await give(bot.id, bot.name, "File the minutes");
    await worker.drain();
    expect(await cardOf(TA, t.id)).toMatchObject({ status: "waiting", runSeen: "waiting_approval" });
    const [ap] = (await withTenant(app.db, TA, (tx) => pendingApprovals(tx, TA))).filter((a) => a.runId === t.runId);
    expect(ap).toMatchObject({ tool: "tasks.update", effect: "write" });
    // The card says in plain words what the bot would do.
    expect(JSON.stringify(ap)).toContain('Task \\"File the minutes\\": move to Done');
    await withTenant(app.db, TA, (tx) => decideApproval(tx, TA, ap!.id, "approve", { id: U, email: person.label }));
    await worker.drain();
    expect(await cardOf(TA, t.id)).toMatchObject({ status: "done" });
  });

  it("a bot adds cards for itself and for a member by email, lists them, and cannot reach another workspace's", async () => {
    const bot = await newBot(TA, { name: "Lister" });
    const gw = new TasksGateway(app.db, new StubGateway());
    const ctx = (tenantId: string, botId: string) => ({ tenantId, botId, runId: "run-x", actor: `bot:${botId}` });
    const c1 = await gw.callTool(ctx(TA, bot.id), "tasks.create", {
      title: "Call the landlord",
      owner: "ada@tasks.example",
      due: "2026-12-20",
      link: "https://example.com/lease",
      contact_email: "landlord@example.com",
    });
    expect(c1.isError).toBeFalsy();
    const id = /task id (\S+)\)/.exec(c1.content)![1]!;
    expect(await cardOf(TA, id)).toMatchObject({
      status: "todo",
      ownerType: "person",
      ownerId: U,
      ownerLabel: "Ada",
      dueOn: "2026-12-20",
      createdBy: `bot:${bot.id}`,
      createdByLabel: "Lister",
      contactEmail: "landlord@example.com",
      runId: null,
    });
    await gw.callTool(ctx(TA, bot.id), "tasks.create", { title: "My follow-up", owner: "me" });
    const mine = JSON.parse((await gw.callTool(ctx(TA, bot.id), "tasks.list", { mine: true })).content);
    expect(mine.map((t: any) => t.title)).toEqual(["My follow-up"]);
    const all = JSON.parse((await gw.callTool(ctx(TA, bot.id), "tasks.list", { status: "todo" })).content);
    expect(all.map((t: any) => t.title)).toEqual(expect.arrayContaining(["Call the landlord", "My follow-up"]));
    // Another bot of this workspace, by name: the card is its, but nothing starts it (only a person starts work).
    const scout = await newBot(TA, { name: "Scout Two" });
    const c2 = await gw.callTool(ctx(TA, bot.id), "tasks.create", { title: "Trial Ollama", owner: "@scout two" });
    expect(c2.isError).toBeFalsy();
    const id2 = /task id (\S+)\)/.exec(c2.content)![1]!;
    expect(await cardOf(TA, id2)).toMatchObject({
      status: "todo",
      ownerType: "bot",
      ownerId: scout.id,
      ownerLabel: "Scout Two",
      runId: null,
    });
    // Not a bot of another workspace, not a name nobody has, not a stranger.
    const elsewhere = await newBot(TB, { name: "Far Bot" });
    for (const who of [elsewhere.name, "Nobody Here", "stranger@elsewhere.example"])
      expect((await gw.callTool(ctx(TA, bot.id), "tasks.create", { title: "x", owner: who })).isError).toBe(true);
    expect((await gw.callTool(ctx(TA, bot.id), "tasks.update", { id })).content).toBe("Say what to change");
    // Another workspace: nothing listed, nothing changed.
    const other = await newBot(TB);
    expect((await gw.callTool(ctx(TB, other.id), "tasks.list", {})).content).toBe("No tasks match.");
    const x = await gw.callTool(ctx(TB, other.id), "tasks.update", { id, status: "done" });
    expect(x).toMatchObject({ isError: true, content: "No task has that id." });
    expect((await cardOf(TA, id)).status).toBe("todo");
    expect(await board(TB)).toEqual([]);
    // A tasks.* call never reaches the connectors behind it.
    const names = (await gw.listTools(TA)).map((t) => t.name);
    expect(names.slice(0, 3)).toEqual(["tasks.list", "tasks.create", "tasks.update"]);
    // RLS: without a tenant setting no row is visible.
    const bare = await app.pool.query("select count(*)::int as n from tasks");
    expect(bare.rows[0].n).toBe(0);
    const [raw] = await withTenant(app.db, TB, (tx) => tx.select().from(tasks).where(eq(tasks.id, id)));
    expect(raw).toBeUndefined();
  });
});
