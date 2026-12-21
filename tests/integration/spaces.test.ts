import { readFileSync } from "node:fs";
import path from "node:path";
import {
  botRuns,
  botSteps,
  bots,
  chats,
  computerSessions,
  computers,
  contactImports,
  contacts,
  createDb,
  type Db,
  dataQuestions,
  dataSources,
  docs,
  documents,
  docVersions,
  memories,
  messages,
  pages,
  pageVersions,
  roomMessages,
  rooms,
  routines,
  SPACE_OWNED_TABLES,
  spaceMembers,
  spaceShares,
  spaces,
  systemScope,
  type Tx,
  tasks,
  triggerEvents,
  vaultItems,
  withSpaceScope,
  withTenant,
} from "@inferazo/db";
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type Client, newTenant, signIn } from "./helpers";

/**
 * Spaces (packages/db spaces-schema.ts). Part 1 checks the database itself, connected as the app role: one of every
 * space-owned resource (and the rows that hang off them) made in the Finance space is invisible, unchangeable and
 * undeletable from General, until it is shared (then readable, still not changeable). Part 2 is the same over HTTP.
 */
const TEN = "tenant-spaces-db";
let app: { db: Db; pool: pg.Pool };
let owner: pg.Client;
let general = "";
const FIN = "space-finance-db";

/** Drizzle wraps the Postgres error; the policy violation is its cause. */
const rlsError = (e: unknown) => /row-level security/.test(String((e as { cause?: Error }).cause?.message ?? e));

const inSpace = <T>(space: string, fn: (tx: Tx) => Promise<T>) =>
  withSpaceScope(space, () => withTenant(app.db, TEN, fn));
const asSystem = <T>(fn: (tx: Tx) => Promise<T>) => systemScope(() => withTenant(app.db, TEN, fn));

/** Every space-owned table, with the id of its Finance row. */
const ITEMS = {
  bots: { table: bots, id: "fin-bot" },
  bot_runs: { table: botRuns, id: "fin-run" },
  rooms: { table: rooms, id: "fin-room" },
  chats: { table: chats, id: "fin-chat" },
  documents: { table: documents, id: "fin-doc" },
  memories: { table: memories, id: "fin-mem" },
  routines: { table: routines, id: "fin-routine" },
  pages: { table: pages, id: "fin-page" },
  docs: { table: docs, id: "fin-docs" },
  computers: { table: computers, id: "fin-pc" },
  tasks: { table: tasks, id: "fin-task" },
  contacts: { table: contacts, id: "fin-contact" },
  contact_imports: { table: contactImports, id: "fin-import" },
  vault_items: { table: vaultItems, id: "fin-vault" },
  data_sources: { table: dataSources, id: "fin-data" },
} as const;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_unit") });
  await owner.connect();
  // A new workspace gets its General space from a trigger.
  await owner.query(
    "insert into organization (id, name, slug, created_at) values ($1, $1, $1, now()) on conflict do nothing",
    [TEN],
  );
  app = createDb(T.appUrl("iz_unit"), 4);
  general = (await asSystem((tx) => tx.select().from(spaces).where(eq(spaces.tenantId, TEN))))[0]!.id;
  await asSystem((tx) => tx.insert(spaces).values({ id: FIN, tenantId: TEN, name: "Finance", kind: "team" }));
  await inSpace(FIN, async (tx) => {
    await tx.insert(bots).values({ id: "fin-bot", tenantId: TEN, name: "Ledger", instructions: "x", createdBy: "u" });
    await tx.insert(botRuns).values({ id: "fin-run", tenantId: TEN, botId: "fin-bot", trigger: "manual", input: "x" });
    await tx
      .insert(botSteps)
      .values({ id: "fin-step", tenantId: TEN, runId: "fin-run", botId: "fin-bot", kind: "tool", status: "ok" });
    await tx.insert(rooms).values({ id: "fin-room", tenantId: TEN, slug: "general", title: "general", createdBy: "u" });
    await tx.insert(roomMessages).values({
      id: "fin-rm",
      tenantId: TEN,
      roomId: "fin-room",
      authorType: "user",
      authorName: "u",
      body: "quarter close",
    });
    await tx.insert(chats).values({ id: "fin-chat", tenantId: TEN, userId: "u", title: "payroll" });
    await tx.insert(messages).values({ id: "fin-msg", tenantId: TEN, chatId: "fin-chat", role: "user", content: "x" });
    await tx.insert(documents).values({
      id: "fin-doc",
      tenantId: TEN,
      uploadedBy: "u",
      filename: "ledger.pdf",
      mime: "application/pdf",
      sizeBytes: 1,
      storageKey: "k",
    });
    await tx
      .insert(memories)
      .values({ id: "fin-mem", tenantId: TEN, ownerType: "user", ownerId: "u", text: "x", sourceType: "manual" });
    await tx.insert(routines).values({
      id: "fin-routine",
      tenantId: TEN,
      botId: "fin-bot",
      name: "Close",
      trigger: "schedule",
      instructions: "x",
      createdBy: "u",
    });
    await tx
      .insert(triggerEvents)
      .values({ id: "fin-te", tenantId: TEN, routineId: "fin-routine", status: "fired", summary: "x" });
    await tx
      .insert(pages)
      .values({ id: "fin-page", tenantId: TEN, kind: "report", title: "P&L", createdBy: "u", sourceType: "built" });
    await tx
      .insert(pageVersions)
      .values({ tenantId: TEN, pageId: "fin-page", version: 1, content: "x", createdBy: "u" });
    await tx.insert(docs).values({ id: "fin-docs", tenantId: TEN, title: "Budget", createdBy: "u" });
    await tx
      .insert(docVersions)
      .values({ tenantId: TEN, docId: "fin-docs", version: 1, title: "Budget", body: "x", savedBy: "u" });
    await tx.insert(computers).values({ id: "fin-pc", tenantId: TEN, name: "desk" });
    await tx.insert(computerSessions).values({
      id: "fin-cs",
      tenantId: TEN,
      computerId: "fin-pc",
      botId: "fin-bot",
      task: "x",
      startedBy: "u",
    });
    await tx.insert(tasks).values({ id: "fin-task", tenantId: TEN, title: "Close March", createdBy: "u" });
    await tx.insert(contacts).values({ id: "fin-contact", tenantId: TEN, name: "Acme Ltd", createdBy: "u" });
    await tx
      .insert(contactImports)
      .values({ id: "fin-import", tenantId: TEN, source: "csv", sourceLabel: "x.csv", requestedBy: "u" });
    await tx.insert(vaultItems).values({
      id: "fin-vault",
      tenantId: TEN,
      kind: "api_key",
      name: "Bank API",
      secretEnc: "sealed",
      createdBy: "u",
    });
    await tx
      .insert(dataSources)
      .values({ id: "fin-data", tenantId: TEN, name: "Ledger DB", kind: "postgres", createdBy: "u" });
    await tx.insert(dataQuestions).values({
      id: "fin-dq",
      tenantId: TEN,
      sourceId: "fin-data",
      createdBy: "u",
      title: "Revenue",
      question: "Revenue by month?",
      sql: "select 1",
    });
  });
});

afterAll(async () => {
  await owner?.end();
  await app?.pool.end();
});

describe("spaces in the database", () => {
  it("covers every space-owned table and every one has the space policies", async () => {
    expect(Object.keys(ITEMS).sort()).toEqual([...SPACE_OWNED_TABLES].sort());
    const r = await owner.query(
      "select tablename, array_to_json(array_agg(policyname order by policyname)) p from pg_policies where tablename = any($1) group by tablename",
      [[...SPACE_OWNED_TABLES]],
    );
    expect(r.rows).toHaveLength(SPACE_OWNED_TABLES.length);
    for (const row of r.rows)
      expect(row.p).toEqual(["space_delete", "space_insert", "space_read", "space_update", "tenant_isolation"]);
  });

  it("puts rows made in a space in that space", async () => {
    for (const [name, { table, id }] of Object.entries(ITEMS)) {
      const [row] = await inSpace(FIN, (tx) => tx.select().from(table).where(eq(table.id, id)));
      expect(row?.spaceId, name).toBe(FIN);
    }
  });

  it("hides every resource type and its rows from another space", async () => {
    for (const [name, { table, id }] of Object.entries(ITEMS)) {
      const seen = await inSpace(general, (tx) => tx.select().from(table).where(eq(table.id, id)));
      expect(seen, name).toEqual([]);
      expect(await inSpace(general, (tx) => tx.$count(table)), name).toBe(0);
    }
    for (const [name, t] of [
      ["messages", messages],
      ["room_messages", roomMessages],
      ["bot_steps", botSteps],
      ["trigger_events", triggerEvents],
      ["page_versions", pageVersions],
      ["doc_versions", docVersions],
      ["computer_sessions", computerSessions],
      ["data_questions", dataQuestions],
    ] as const) {
      expect(await inSpace(general, (tx) => tx.$count(t)), name).toBe(0);
      expect(await inSpace(FIN, (tx) => tx.$count(t)), name).toBe(1);
    }
  });

  it("can't change, delete or write into another space", async () => {
    for (const [name, { table, id }] of Object.entries(ITEMS)) {
      const del = await inSpace(general, (tx) => tx.delete(table).where(eq(table.id, id)).returning());
      expect(del, name).toEqual([]);
    }
    const upd = await inSpace(general, (tx) =>
      tx.update(bots).set({ name: "Stolen" }).where(eq(bots.id, "fin-bot")).returning(),
    );
    expect(upd).toEqual([]);
    // Naming another space on insert is refused by the policy.
    await expect(
      inSpace(general, (tx) =>
        tx.insert(chats).values({ id: "sneak", tenantId: TEN, spaceId: FIN, userId: "u", title: "x" }),
      ),
    ).rejects.toSatisfy(rlsError);
    // Nor can a child row be hung off another space's parent.
    await expect(
      inSpace(general, (tx) =>
        tx.insert(messages).values({ id: "sneak-m", tenantId: TEN, chatId: "fin-chat", role: "user", content: "x" }),
      ),
    ).rejects.toSatisfy(rlsError);
    // Moving a row out of its space is refused too.
    await expect(
      inSpace(FIN, (tx) => tx.update(chats).set({ spaceId: general }).where(eq(chats.id, "fin-chat"))),
    ).rejects.toSatisfy(rlsError);
    expect(await inSpace(FIN, (tx) => tx.$count(bots))).toBe(1);
  });

  it("a scope with no space sees nothing; a system task sees every space", async () => {
    const none = await withSpaceScope("", () => withTenant(app.db, TEN, (tx) => tx.$count(bots)));
    expect(none).toBe(0);
    expect(await asSystem((tx) => tx.$count(bots))).toBe(1);
  });

  it("system inserts land in the bot's or General space", async () => {
    await asSystem(async (tx) => {
      await tx
        .insert(botRuns)
        .values({ id: "sys-run", tenantId: TEN, botId: "fin-bot", trigger: "schedule", input: "x" });
      await tx.insert(memories).values({
        id: "sys-mem",
        tenantId: TEN,
        ownerType: "bot",
        ownerId: "fin-bot",
        text: "x",
        sourceType: "bot_run",
      });
      await tx.insert(chats).values({ id: "sys-chat", tenantId: TEN, userId: "u", title: "x" });
      // A bot's file stored with no space scope (its email attachments): the bot's space, not General (migration 0062).
      const doc = { tenantId: TEN, filename: "x.txt", mime: "text/plain", sizeBytes: 1, storageKey: "k" };
      await tx.insert(documents).values({ ...doc, id: "sys-bot-doc", uploadedBy: "bot:fin-bot" });
      await tx.insert(documents).values({ ...doc, id: "sys-doc", uploadedBy: "u" });
    });
    const r = await asSystem((tx) =>
      tx.execute<{ id: string; space_id: string }>(
        sql`select id, space_id from bot_runs where id = 'sys-run' union all select id, space_id from memories where id = 'sys-mem' union all select id, space_id from chats where id = 'sys-chat' union all select id, space_id from documents where id in ('sys-bot-doc', 'sys-doc')`,
      ),
    );
    expect(Object.fromEntries(r.rows.map((x) => [x.id, x.space_id]))).toEqual({
      "sys-run": FIN,
      "sys-mem": FIN,
      "sys-chat": general,
      "sys-bot-doc": FIN,
      "sys-doc": general,
    });
    await owner.query("delete from documents where id in ('sys-bot-doc', 'sys-doc')"); // later tests count documents
  });

  it("migration 0062 moves a bot's mailed attachments out of General, and nothing else", async () => {
    // As before the fix: the attachment of a Finance bot's mail filed in General, next to a person's General file.
    const doc = { filename: "x.txt", mime: "text/plain", size_bytes: 1, storage_key: "k" };
    for (const [id, by] of [
      ["mail-doc", "bot:fin-bot"],
      ["person-doc", "u"],
    ] as const)
      await owner.query(
        "insert into documents (id, tenant_id, uploaded_by, filename, mime, size_bytes, storage_key, space_id) values ($1, $2, $3, $4, $5, $6, $7, $8)",
        [id, TEN, by, doc.filename, doc.mime, doc.size_bytes, doc.storage_key, general],
      );
    await owner.query(
      `insert into bot_mail (id, tenant_id, bot_id, direction, status, from_addr, to_addr, source, attachments)
       values ('mail-1', $1, 'fin-bot', 'in', 'received', 'a@b.example', 'ledger@bots.example', 'resend', $2)`,
      [
        TEN,
        JSON.stringify([
          { name: "x.txt", size: 1, documentId: "mail-doc" },
          { name: "y.txt", size: 1 },
        ]),
      ],
    );
    const migration = readFileSync(
      path.join(
        path.dirname(new URL(import.meta.url).pathname),
        "../../packages/db/migrations/0062_bot_documents_space.sql",
      ),
      "utf8",
    );
    const backfill = migration.slice(migration.indexOf('UPDATE "documents"'));
    await owner.query(backfill);
    const r = await owner.query("select id, space_id from documents where id in ('mail-doc', 'person-doc')");
    expect(Object.fromEntries(r.rows.map((x) => [x.id, x.space_id]))).toEqual({
      "mail-doc": FIN,
      "person-doc": general,
    });
    await owner.query("delete from documents where id in ('mail-doc', 'person-doc')");
    await owner.query("delete from bot_mail where id = 'mail-1'");
  });

  it("names are unique per space, not per workspace", async () => {
    await inSpace(general, (tx) =>
      tx.insert(bots).values({ id: "gen-bot", tenantId: TEN, name: "Ledger", instructions: "x", createdBy: "u" }),
    );
    expect(await asSystem((tx) => tx.$count(bots, eq(bots.name, "Ledger")))).toBe(2);
  });

  it("a shared item is readable in the other space, and still not changeable there", async () => {
    await asSystem((tx) =>
      tx.insert(spaceShares).values([
        { tenantId: TEN, spaceId: general, resourceType: "bot", resourceId: "fin-bot", fromSpaceId: FIN },
        { tenantId: TEN, spaceId: general, resourceType: "document", resourceId: "fin-doc", fromSpaceId: FIN },
        { tenantId: TEN, spaceId: general, resourceType: "doc", resourceId: "fin-docs", fromSpaceId: FIN },
        { tenantId: TEN, spaceId: general, resourceType: "page", resourceId: "fin-page", fromSpaceId: FIN },
        { tenantId: TEN, spaceId: general, resourceType: "routine", resourceId: "fin-routine", fromSpaceId: FIN },
        { tenantId: TEN, spaceId: general, resourceType: "computer", resourceId: "fin-pc", fromSpaceId: FIN },
      ]),
    );
    for (const k of ["bots", "documents", "docs", "pages", "routines", "computers"] as const) {
      const { table, id } = ITEMS[k];
      expect(
        await inSpace(general, (tx) => tx.select({ id: table.id }).from(table).where(eq(table.id, id))),
        k,
      ).toEqual([{ id }]);
      const del = await inSpace(general, (tx) => tx.delete(table).where(eq(table.id, id)).returning());
      expect(del, k).toEqual([]);
    }
    // The shared doc's and page's own history comes along (read-only); unshared things stay hidden.
    expect(await inSpace(general, (tx) => tx.$count(docVersions))).toBe(1);
    expect(await inSpace(general, (tx) => tx.$count(chats))).toBe(1); // sys-chat only (General)
    await asSystem((tx) => tx.delete(spaceShares).where(eq(spaceShares.tenantId, TEN)));
    expect(await inSpace(general, (tx) => tx.$count(documents))).toBe(0);
  });

  it("members join General when they join the workspace and leave every space when they go", async () => {
    await owner.query(
      `insert into "user" (id, name, email, email_verified, created_at, updated_at) values ('sp-u', 'U', 'sp-u@spaces.example', true, now(), now()) on conflict do nothing`,
    );
    await owner.query(
      "insert into member (id, organization_id, user_id, role, created_at) values ('sp-m', $1, 'sp-u', 'member', now())",
      [TEN],
    );
    await asSystem((tx) => tx.insert(spaceMembers).values({ tenantId: TEN, spaceId: FIN, userId: "sp-u" }));
    const mine = await asSystem((tx) =>
      tx
        .select({ s: spaceMembers.spaceId, r: spaceMembers.role })
        .from(spaceMembers)
        .where(eq(spaceMembers.userId, "sp-u")),
    );
    expect(mine.map((m) => m.s).sort()).toEqual([general, FIN].sort());
    await owner.query("delete from member where id = 'sp-m'");
    expect(await asSystem((tx) => tx.$count(spaceMembers, eq(spaceMembers.userId, "sp-u")))).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Over HTTP: the switcher, the Spaces page's rules and isolation of each resource through the real routes.

const env = inject("saas");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;

describe("spaces over HTTP", () => {
  let ann: Client;
  let sam: Client;
  let samId = "";
  let finance = "";
  let gen = "";

  beforeAll(async () => {
    ({ c: ann } = await newTenant(base, outbox, "ann@spaces-a.example", "Spaces A"));
    await ann.json("POST", "/api/admin/invitations", { email: "sam@spaces-a.example", role: "member" }, 201);
    sam = await signIn(base, outbox, "sam@spaces-a.example");
    const { invitations } = await ann.json("GET", "/api/admin/members");
    await sam.json("POST", "/api/invitations/accept", { id: invitations[0].id });
    samId = (await sam.json("GET", "/api/auth/get-session")).user.id;
  });

  it("everyone starts in General", async () => {
    const a = await ann.json("GET", "/api/spaces");
    expect(a.mine.map((s: any) => s.name)).toEqual(["General"]);
    gen = a.current;
    expect((await sam.json("GET", "/api/spaces")).current).toBe(gen);
  });

  it("only admins make team spaces; anyone makes a private one", async () => {
    await sam.json("POST", "/api/spaces", { name: "Sam's team", kind: "team" }, 403);
    const p = await sam.json("POST", "/api/spaces", { name: "Private", kind: "private" }, 201);
    // Two people may each have a space called Private.
    await ann.json("POST", "/api/spaces", { name: "Private", kind: "private" }, 201);
    finance = (await ann.json("POST", "/api/spaces", { name: "Finance team", kind: "team" }, 201)).id;
    await ann.json("POST", "/api/spaces", { name: "Finance team", kind: "team" }, 409);
    // Ann (an admin) does not see Sam's private space; Sam does not see Finance.
    expect((await ann.json("GET", "/api/spaces")).all.some((s: any) => s.id === p.id)).toBe(false);
    expect((await sam.json("GET", "/api/spaces")).all.some((s: any) => s.id === finance)).toBe(false);
    await sam.json("POST", "/api/spaces/current", { spaceId: finance }, 404);
    await sam.json("GET", `/api/spaces/${finance}/members`, undefined, 404);
    await ann.json("GET", `/api/spaces/${p.id}/members`, undefined, 404);
  });

  it("keeps each resource in its space", async () => {
    await ann.json("POST", "/api/spaces/current", { spaceId: finance });
    expect((await ann.json("GET", "/api/spaces")).current).toBe(finance);
    const bot = await ann.json("POST", "/api/bots", { name: "Ledger", instructions: "Keep the books." }, 201);
    await ann.json("POST", "/api/memory", { text: "Closes the books on the 5th" }, 201);
    await ann.json("POST", "/api/computers", { name: "fin-desk" }, 201);
    await ann.json("POST", "/api/library/docs", { title: "Budget 2027", body: "Numbers." }, 201);
    await ann.json(
      "POST",
      "/api/bots/routines",
      { botId: bot.bot.id, name: "Month end", instructions: "Close.", cron: "0 7 1 * *" },
      201,
    );
    await ann.json("POST", "/api/bots/rooms/general/messages", { body: "Finance only" }, 201);
    // The task board in a team space offers only that space's members (Sam is not in Finance yet).
    const people = (await ann.json("GET", "/api/tasks")).people.map((p: any) => p.email);
    expect(people).toEqual(["ann@spaces-a.example"]);
    await ann.json("POST", "/api/tasks", { title: "Close March", owner: { type: "person", id: samId } }, 400);
    await ann.json("POST", "/api/tasks", { title: "Close March" }, 201);

    const look = async (c: Client) => ({
      bots: (await c.json("GET", "/api/bots")).bots.map((b: any) => b.name),
      memory: JSON.stringify(await c.json("GET", "/api/memory")).includes("5th"),
      computers: JSON.stringify(await c.json("GET", "/api/computers")).includes("fin-desk"),
      docs: (await c.json("GET", "/api/library/docs")).docs.map((d: any) => d.title),
      routines: (await c.json("GET", "/api/bots/routines")).routines.map((r: any) => r.name),
      room: (await c.json("GET", "/api/bots/rooms/general/messages")).messages.some(
        (m: any) => m.body === "Finance only",
      ),
    });
    const inFinance = await look(ann);
    expect(inFinance).toMatchObject({
      bots: ["Ledger"],
      memory: true,
      computers: true,
      docs: ["Budget 2027"],
      routines: ["Month end"],
      room: true,
    });
    // The same person back in General sees none of it; so does Sam.
    await ann.json("POST", "/api/spaces/current", { spaceId: gen });
    for (const c of [ann, sam])
      expect(await look(c)).toEqual({ bots: [], memory: false, computers: false, docs: [], routines: [], room: false });
    // A bot of the same name can be made in General.
    await ann.json("POST", "/api/bots", { name: "Ledger", instructions: "General ledger." }, 201);
  });

  it("search finds a space's task cards, contacts and docs only in that space", async () => {
    await ann.json("POST", "/api/spaces/current", { spaceId: finance });
    await ann.json("POST", "/api/contacts", { name: "March Auditors" }, 201);
    const found = async (c: Client) =>
      (await c.json("GET", "/api/search?q=march")).items.map((i: any) => `${i.type}:${i.title}`).sort();
    expect(await found(ann)).toEqual(["contact:March Auditors", "task:Close March"]);
    expect((await ann.json("GET", "/api/search?q=budget")).items.map((i: any) => i.title)).toEqual(["Budget 2027"]);
    await ann.json("POST", "/api/spaces/current", { spaceId: gen });
    expect(await found(ann)).toEqual([]);
    expect(await found(sam)).toEqual([]);
    expect((await ann.json("GET", "/api/search?q=budget")).items).toEqual([]);
  });

  it("adds people per space, and shares items read-only", async () => {
    await ann.json("POST", `/api/spaces/${finance}/members`, { userId: samId, role: "member" }, 201);
    await sam.json("POST", "/api/spaces/current", { spaceId: finance });
    expect((await sam.json("GET", "/api/bots")).bots.map((b: any) => b.name)).toEqual(["Ledger"]);
    // Sam is a member, not a manager: can't add people or archive.
    await sam.json("PATCH", `/api/spaces/${finance}`, { archived: true }, 403);
    // Share Finance's doc into General.
    await ann.json("POST", "/api/spaces/current", { spaceId: finance });
    const { items } = await ann.json("GET", "/api/spaces/shares");
    const doc = items.find((i: any) => i.type === "doc");
    expect(doc).toBeUndefined(); // a private doc can't be shared until it is shared with the workspace
    const bot = items.find((i: any) => i.type === "bot");
    await ann.json("POST", "/api/spaces/shares", { type: "bot", id: bot.id, spaceId: gen }, 201);
    await sam.json("POST", "/api/spaces/current", { spaceId: gen });
    expect((await sam.json("GET", "/api/bots")).bots.map((b: any) => b.name).sort()).toEqual(["Ledger", "Ledger"]);
    await ann.json("DELETE", "/api/spaces/shares", { type: "bot", id: bot.id, spaceId: gen });
    expect((await sam.json("GET", "/api/bots")).bots).toHaveLength(1);
    // Taking Sam out of Finance sends him back to General on his next request.
    await ann.json("DELETE", `/api/spaces/${finance}/members/${samId}`);
    await sam.json("POST", "/api/spaces/current", { spaceId: finance }, 404);
  });

  it("archives a space (not General)", async () => {
    await ann.json("PATCH", `/api/spaces/${gen}`, { archived: true }, 400);
    await ann.json("PATCH", `/api/spaces/${finance}`, { archived: true });
    expect((await ann.json("GET", "/api/spaces")).mine.some((s: any) => s.id === finance)).toBe(false);
    await ann.json("PATCH", `/api/spaces/${finance}`, { archived: false });
    const acts = await ann.json("GET", "/api/activity?limit=50");
    expect(JSON.stringify(acts)).toContain("space.archive");
  });
});
