import { LocalStorage } from "@inferazo/core";
import { runDueDataReports } from "@inferazo/data";
import { getDb } from "@inferazo/db";
import { strToU8, zipSync } from "fflate";
import mysql from "mysql2/promise";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type Client, fakeRequests, inviteLink, newTenant, signIn } from "./helpers";

/**
 * Ask → Data over HTTP. On the office server (on-prem): a real Postgres and a real MariaDB, each with a read-only
 * user and a function that tries to write; injection attempts; time and row limits. On Inferazo Cloud: uploads
 * (CSV, XLSX, SQLite), private addresses refused, isolation between people and workspaces, saving a question as a
 * page and as a routine report.
 */
const onprem = inject("onprem");
const saas = inject("saas");
const fake = inject("fakeLlm");

const ORDERS: [number, string, number, string][] = [
  [1, "Acme", 120.5, "2026-01-05"],
  [2, "Birch", 80, "2026-01-05"],
  [3, "Acme", 40, "2026-02-10"],
  [4, "Cedar", 300, "2026-03-01"],
];
const CSV = `id,customer,total,placed_on\n${ORDERS.map((r) => r.join(",")).join("\n")}\n`;

function upload(c: Client, name: string, bytes: Uint8Array | string, extra: Record<string, string> = {}) {
  const fd = new FormData();
  fd.append("file", new Blob([bytes as BlobPart]), name);
  for (const [k, v] of Object.entries(extra)) fd.append(k, v);
  return c.req("POST", "/api/data/sources", fd);
}

describe("Data on an office server: Postgres and MariaDB", () => {
  const base = onprem.APP_URL as string;
  const outbox = onprem.MAIL_OUTBOX_DIR as string;
  let admin: Client;
  let owner: pg.Client;
  let sample: pg.Client;
  let root: mysql.Connection;
  let pgSource = "";
  let pgSuper = "";
  let mySource = "";
  let myRoot = "";

  beforeAll(async () => {
    admin = await newTenant(base, outbox, "dana@harbor.example", "Harbor Legal").then(
      (t) => t.c,
      () => signIn(base, outbox, "dana@harbor.example"),
    );
    owner = new pg.Client({ connectionString: T.ownerUrl });
    await owner.connect();
    await owner.query("DROP DATABASE IF EXISTS iz_data_sample");
    await owner.query("CREATE DATABASE iz_data_sample");
    await owner.query("DROP ROLE IF EXISTS iz_reader");
    await owner.query("CREATE ROLE iz_reader LOGIN PASSWORD 'reader-pass-9'");
    sample = new pg.Client({ connectionString: T.ownerUrlFor("iz_data_sample") });
    await sample.connect();
    await sample.query(`
      CREATE TABLE orders (id int primary key, customer text, total numeric(10,2), placed_on date);
      CREATE TABLE audit_notes (note text);
      CREATE FUNCTION sneaky_write() RETURNS int LANGUAGE plpgsql AS $$ BEGIN INSERT INTO audit_notes VALUES ('written'); RETURN 1; END $$;
      GRANT SELECT ON ALL TABLES IN SCHEMA public TO iz_reader;`);
    for (const r of ORDERS) await sample.query("INSERT INTO orders VALUES ($1, $2, $3, $4)", r);

    root = await mysql.createConnection({
      host: "127.0.0.1",
      port: T.mysqlPort,
      user: "root",
      password: "iz-root",
      database: "shop",
      multipleStatements: true,
    });
    await root.query(`
      DROP TABLE IF EXISTS orders; DROP TABLE IF EXISTS audit_notes; DROP FUNCTION IF EXISTS sneaky_write;
      CREATE TABLE orders (id int primary key, customer varchar(40), total decimal(10,2), placed_on date);
      CREATE TABLE audit_notes (note varchar(40));
      CREATE FUNCTION sneaky_write() RETURNS int MODIFIES SQL DATA BEGIN INSERT INTO audit_notes VALUES ('written'); RETURN 1; END;
      CREATE USER IF NOT EXISTS 'reader'@'%' IDENTIFIED BY 'reader-pass-9';
      GRANT SELECT ON shop.* TO 'reader'@'%';`);
    for (const r of ORDERS) await root.query("INSERT INTO orders VALUES (?, ?, ?, ?)", r);
  });

  afterAll(async () => {
    for (const id of [pgSource, pgSuper, mySource, myRoot])
      if (id) await admin.del(`/api/data/sources/${id}`).catch(() => {});
    await sample?.end();
    await owner?.query("DROP DATABASE IF EXISTS iz_data_sample WITH (FORCE)").catch(() => {});
    await owner?.end();
    await root?.end();
  });

  it("connects a Postgres database; a wrong password or a closed port is said plainly and nothing is saved", async () => {
    const conn = {
      kind: "postgres",
      name: "Shop (Postgres)",
      host: "127.0.0.1",
      port: T.pgPort,
      database: "iz_data_sample",
      user: "iz_reader",
      password: "reader-pass-9",
    };
    const bad = await admin.post("/api/data/sources", { ...conn, password: "wrong" });
    expect(bad.status).toBe(424);
    expect((await bad.json()).error).toMatch(/did not accept that user name and password/);
    const closed = await admin.post("/api/data/sources", { ...conn, port: 1 });
    expect(closed.status).toBe(424);
    expect((await admin.post("/api/data/sources", { ...conn, kind: "oracle" })).status).toBe(400);

    const r = await admin.json("POST", "/api/data/sources", { ...conn, workspace: true }, 201);
    pgSource = r.source.id;
    expect(r.source.tables.map((t: any) => t.name).sort()).toEqual(["audit_notes", "orders"]);
    expect(r.source.tables.find((t: any) => t.name === "orders").columns.map((c: any) => c.name)).toEqual([
      "id",
      "customer",
      "total",
      "placed_on",
    ]);
    // The password never comes back, and is stored sealed.
    const list = await admin.json("GET", "/api/data/sources");
    expect(JSON.stringify([r, list])).not.toContain("reader-pass-9");
    expect(JSON.stringify(list)).not.toContain("secretEnc");
    expect(list.privacy).toMatch(/not through the model/);
    const app = new pg.Client({ connectionString: T.ownerUrlFor("iz_onprem") });
    await app.connect();
    const row = (await app.query("select secret_enc, config from data_sources where id = $1", [pgSource])).rows[0];
    await app.end();
    expect(row.secret_enc).toMatch(/^c1:/);
    expect(JSON.stringify(row)).not.toContain("reader-pass-9");
  });

  it("answers a question: the model gets table names and the question, never rows; the page gets SQL, rows and a chart", async () => {
    await fetch(`${fake}/__reset`);
    const r = await admin.json("POST", `/api/data/sources/${pgSource}/ask`, { question: "Total by customer?" });
    // The model's comment and trailing semicolon are gone from what was run.
    expect(r.sql).toMatch(
      /^SELECT customer, SUM\(total\) AS total\s+FROM orders GROUP BY customer ORDER BY total DESC$/,
    );
    expect(r.columns).toEqual(["customer", "total"]);
    expect(r.rows).toEqual([
      ["Cedar", 300],
      ["Acme", 160.5],
      ["Birch", 80],
    ]);
    expect(r.chart).toEqual({ type: "bar", x: 0, y: 1 });
    expect(r.model).toBe("local-qwen");
    expect(r.truncated).toBe(false);
    const sent = JSON.stringify((await fakeRequests(fake)).map((q) => q.body.messages));
    expect(sent).toContain("orders(id integer, customer text, total numeric, placed_on date)");
    expect(sent).toContain("PostgreSQL");
    expect(sent).not.toContain("Cedar");
    expect(sent).not.toContain("reader-pass-9");

    const dates = await admin.json("POST", `/api/data/sources/${pgSource}/ask`, { question: "Totals by month" });
    expect(dates.rows[0]).toEqual(["2026-01-05", 200.5]);
    expect(dates.chart.type).toBe("line");
  });

  it("refuses a query that would change data, even when the model writes it twice; the data is untouched", async () => {
    const drop = await admin.json("POST", `/api/data/sources/${pgSource}/ask`, { question: "drop everything" });
    expect(drop.cannot).toMatch(/was not run/);
    expect(drop.rows).toBeUndefined();
    const two = await admin.json("POST", `/api/data/sources/${pgSource}/ask`, { question: "two statements please" });
    expect(two.cannot).toMatch(/Only one query/);
    expect((await sample.query("select count(*)::int n from orders")).rows[0].n).toBe(4);
    const none = await admin.json("POST", `/api/data/sources/${pgSource}/ask`, { question: "What are the salaries?" });
    expect(none.cannot).toMatch(/no table of salaries/);
    const log = (await admin.json("GET", "/api/activity")).activity as any[];
    expect(log.some((l) => l.action === "data.query_refused")).toBe(true);
    expect(log.some((l) => l.action === "data.ask")).toBe(true);
  });

  it("gives the model the database's error once, and runs the corrected query", async () => {
    await fetch(`${fake}/__reset`);
    const r = await admin.json("POST", `/api/data/sources/${pgSource}/ask`, { question: "fix it: total by customer" });
    expect(r.rows).toHaveLength(3);
    const reqs = await fakeRequests(fake);
    expect(reqs).toHaveLength(2);
    expect(reqs[1].body.messages.at(-1).content).toMatch(/no_such_column/);
  });

  it("a person's own SQL meets the same guard: injection attempts are refused before the database sees them", async () => {
    const attempts = [
      "DROP TABLE orders",
      "DELETE FROM orders",
      "UPDATE orders SET total = 0",
      "INSERT INTO audit_notes VALUES ('x')",
      "SELECT 1; DROP TABLE orders",
      "SELECT * FROM orders; DELETE FROM orders; --",
      "SELECT 'a\\'; DROP TABLE orders; --'",
      "SELECT $$;$$; DROP TABLE orders",
      "WITH gone AS (DELETE FROM orders RETURNING *) SELECT * FROM gone",
      "SELECT * INTO stolen FROM orders",
      "SELECT * FROM orders FOR UPDATE",
      "COPY orders TO '/tmp/orders.csv'",
      "SELECT pg_read_file('/etc/passwd')",
      "SELECT pg_sleep(30)",
      "SELECT set_config('statement_timeout', '0', false)",
      "SELECT lo_import('/etc/passwd')",
      "SELECT * FROM dblink('host=127.0.0.1', 'select 1') AS t(x int)",
      "SET statement_timeout = 0",
      "CREATE TABLE x (a int)",
      "TRUNCATE orders",
      "GRANT ALL ON orders TO public",
      "",
    ];
    for (const sql of attempts) {
      const r = await admin.post(`/api/data/sources/${pgSource}/run`, { sql });
      expect(r.status, sql).toBe(400);
      expect((await r.json()).code, sql).toBe("sql_refused");
    }
    expect((await sample.query("select count(*)::int n from orders")).rows[0].n).toBe(4);
    expect((await sample.query("select count(*)::int n from audit_notes")).rows[0].n).toBe(0);
    const ok = await admin.json("POST", `/api/data/sources/${pgSource}/run`, {
      sql: "SELECT customer FROM orders WHERE customer = 'Acme''s; DROP TABLE orders' OR id = 1 /* a comment */",
    });
    expect(ok.rows).toEqual([["Acme"]]);
    expect(ok.model).toBeNull();
  });

  it("the read-only transaction holds even for a superuser and a function that writes", async () => {
    // Connected as the database's owner (a superuser): the guard cannot know sneaky_write() inserts a row.
    const r = await admin.json(
      "POST",
      "/api/data/sources",
      {
        kind: "postgres",
        name: "Shop as superuser",
        host: "127.0.0.1",
        port: T.pgPort,
        database: "iz_data_sample",
        user: "inferazo",
        password: "inferazo",
      },
      201,
    );
    pgSuper = r.source.id;
    const w = await admin.post(`/api/data/sources/${pgSuper}/run`, { sql: "SELECT sneaky_write()" });
    expect(w.status).toBe(400);
    expect((await w.json()).error).toMatch(/read-only transaction|only queries that read/i);
    expect((await sample.query("select count(*)::int n from audit_notes")).rows[0].n).toBe(0);
  });

  it("stops a query at the time limit and returns at most 1,000 rows", async () => {
    const started = Date.now();
    const slow = await admin.post(`/api/data/sources/${pgSource}/run`, {
      sql: "SELECT count(*) FROM generate_series(1, 100000000000) AS g",
    });
    expect(slow.status).toBe(408);
    expect((await slow.json()).error).toMatch(/was stopped/);
    expect(Date.now() - started).toBeLessThan(12_000);
    const many = await admin.json("POST", `/api/data/sources/${pgSource}/run`, {
      sql: "SELECT g AS n FROM generate_series(1, 5000) AS g",
    });
    expect(many.rows).toHaveLength(1000);
    expect(many.truncated).toBe(true);
  });

  it("MariaDB: connects with a read-only user, answers, and refuses writes at every layer", async () => {
    const conn = {
      kind: "mysql",
      name: "Shop (MariaDB)",
      host: "127.0.0.1",
      port: T.mysqlPort,
      database: "shop",
      user: "reader",
      password: "reader-pass-9",
    };
    expect((await admin.post("/api/data/sources", { ...conn, password: "nope" })).status).toBe(424);
    const r = await admin.json("POST", "/api/data/sources", conn, 201);
    mySource = r.source.id;
    expect(r.source.tables.map((t: any) => t.name).sort()).toEqual(["audit_notes", "orders"]);
    await fetch(`${fake}/__reset`);
    const a = await admin.json("POST", `/api/data/sources/${mySource}/ask`, { question: "Total by customer?" });
    expect(a.rows).toEqual([
      ["Cedar", 300],
      ["Acme", 160.5],
      ["Birch", 80],
    ]);
    expect(JSON.stringify((await fakeRequests(fake))[0].body.messages)).toContain("MySQL / MariaDB");
    for (const sql of [
      "DELETE FROM orders",
      "SELECT * FROM orders INTO OUTFILE '/tmp/orders.csv'",
      "SELECT LOAD_FILE('/etc/passwd')",
      "SELECT SLEEP(30)",
      "SELECT 1 /*! ; DROP TABLE orders */",
      "SELECT 1; DROP TABLE orders",
      "SELECT 'a\\'; DROP TABLE orders; -- '",
      "REPLACE INTO orders VALUES (1, 'x', 1, '2026-01-01')",
      "SELECT * FROM orders LOCK IN SHARE MODE",
    ]) {
      const x = await admin.post(`/api/data/sources/${mySource}/run`, { sql });
      expect(x.status, sql).toBe(400);
      expect((await x.json()).code, sql).toBe("sql_refused");
    }
    // An explicit LIMIT above ours is still cut at 1,000 rows.
    const many = await admin.json("POST", `/api/data/sources/${mySource}/run`, {
      sql: "SELECT a.id FROM orders a, orders b, orders c, orders d, orders e, orders f LIMIT 100000",
    });
    expect(many.rows).toHaveLength(1000);
    expect(many.truncated).toBe(true);

    // As root, a function that writes: the read-only transaction refuses it.
    const rr = await admin.json(
      "POST",
      "/api/data/sources",
      { ...conn, name: "Shop as root", user: "root", password: "iz-root" },
      201,
    );
    myRoot = rr.source.id;
    const w = await admin.post(`/api/data/sources/${myRoot}/run`, { sql: "SELECT sneaky_write()" });
    expect(w.status).toBe(400);
    const [rows] = await root.query("select count(*) as n from audit_notes");
    expect(Number((rows as any[])[0].n)).toBe(0);
    const [left] = await root.query("select count(*) as n from orders");
    expect(Number((left as any[])[0].n)).toBe(4);
  });

  it("removing a source removes it for everyone", async () => {
    await admin.del(`/api/data/sources/${pgSuper}`);
    pgSuper = "";
    const list = await admin.json("GET", "/api/data/sources");
    expect(list.sources.some((s: any) => s.name === "Shop as superuser")).toBe(false);
    expect(list.mode).toBe("onprem");
    expect(list.canConnect).toBe(true);
  });
});

describe("Data on Inferazo Cloud: uploads, private addresses, people and workspaces", () => {
  const base = saas.APP_URL as string;
  const outbox = saas.MAIL_OUTBOX_DIR as string;
  let A: Client;
  let M: Client;
  let B: Client;
  let csvId = "";
  let owner: pg.Client;

  beforeAll(async () => {
    owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_saas") });
    await owner.connect();
    ({ c: A } = await newTenant(base, outbox, "ada@data-a.example", "Data A"));
    ({ c: B } = await newTenant(base, outbox, "bo@data-b.example", "Data B"));
    await A.json("POST", "/api/admin/invitations", { email: "mel@data-a.example", role: "member" }, 201);
    M = await signIn(base, outbox, "mel@data-a.example");
    await M.json("POST", "/api/invitations/accept", { id: inviteLink(outbox, "mel@data-a.example") });
  });
  afterAll(async () => {
    await owner.end();
  });

  it("never connects to private, local or metadata addresses, and only admins connect databases", async () => {
    const conn = { kind: "postgres", port: T.pgPort, database: "inferazo", user: "inferazo", password: "inferazo" };
    for (const host of ["127.0.0.1", "localhost", "10.0.0.5", "192.168.1.10", "169.254.169.254", "[::1]", "0.0.0.0"]) {
      const r = await A.post("/api/data/sources", { ...conn, host });
      expect(r.status, host).toBe(400);
      const body = await r.json();
      expect(body.code, host).toBe("host_refused");
      expect(body.error, host).toMatch(/private or local|could not be found/);
    }
    const m = await M.post("/api/data/sources", { ...conn, host: "db.example.com" });
    expect(m.status).toBe(403);
    expect((await A.json("GET", "/api/data/sources")).sources).toEqual([]);
    expect((await M.json("GET", "/api/data/sources")).canConnect).toBe(false);
  });

  it("uploads a CSV and answers a question about it", async () => {
    const r = await upload(A, "Orders.csv", CSV);
    expect(r.status).toBe(201);
    const s = (await r.json()).source;
    csvId = s.id;
    expect(s.kind).toBe("upload");
    expect(s.tables).toEqual([
      {
        name: "orders",
        columns: [
          { name: "id", type: "INTEGER" },
          { name: "customer", type: "TEXT" },
          { name: "total", type: "REAL" },
          { name: "placed_on", type: "TEXT" },
        ],
      },
    ]);
    const a = await A.json("POST", `/api/data/sources/${csvId}/ask`, { question: "Total by customer?" });
    expect(a.rows).toEqual([
      ["Cedar", 300],
      ["Acme", 160.5],
      ["Birch", 80],
    ]);
    expect(a.chart).toEqual({ type: "bar", x: 0, y: 1 });
    for (const sql of [
      "DELETE FROM orders",
      "ATTACH DATABASE '/etc/passwd' AS p",
      "PRAGMA writable_schema = 1",
      "SELECT load_extension('/tmp/x.so')",
      "SELECT 1; DROP TABLE orders",
    ]) {
      const x = await A.post(`/api/data/sources/${csvId}/run`, { sql });
      expect(x.status, sql).toBe(400);
    }
    const slow = await A.post(`/api/data/sources/${csvId}/run`, {
      sql: "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT count(*) FROM n",
    });
    expect(slow.status).toBe(408);
    expect(
      (await A.json("POST", `/api/data/sources/${csvId}/run`, { sql: "SELECT count(*) AS n FROM orders" })).rows,
    ).toEqual([[4]]);
  });

  it("uploads an XLSX workbook; refuses files it does not read", async () => {
    const sheet = `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>customer</t></is></c><c r="B1" t="inlineStr"><is><t>total</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Acme</t></is></c><c r="B2"><v>12.5</v></c></row></sheetData></worksheet>`;
    const xlsx = zipSync({
      "xl/workbook.xml": strToU8(
        `<workbook><sheets><sheet name="Orders" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      ),
      "xl/_rels/workbook.xml.rels": strToU8(
        `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
      ),
      "xl/worksheets/sheet1.xml": strToU8(sheet),
    });
    const r = await upload(M, "book.xlsx", xlsx);
    expect(r.status).toBe(201);
    const s = (await r.json()).source;
    expect(s.tables[0].name).toBe("orders");
    const a = await M.json("POST", `/api/data/sources/${s.id}/run`, { sql: "SELECT customer, total FROM orders" });
    expect(a.rows).toEqual([["Acme", 12.5]]);
    expect((await upload(A, "notes.pdf", "%PDF-1.7 nothing")).status).toBe(400);
    expect((await upload(A, "old.xls", new Uint8Array([0xd0, 0xcf, 0x11, 0xe0]))).status).toBe(400);
    expect((await upload(A, "empty.csv", "")).status).toBe(400);
    const junk = await upload(A, "broken.sqlite", "SQLite format 3\u0000 and then rubbish that is no database at all");
    expect(junk.status).toBe(400);
    await M.del(`/api/data/sources/${s.id}`);
  });

  it("a source is its owner's until shared; another workspace never sees it", async () => {
    expect((await M.json("GET", "/api/data/sources")).sources.some((s: any) => s.id === csvId)).toBe(false);
    expect((await M.post(`/api/data/sources/${csvId}/ask`, { question: "Total by customer?" })).status).toBe(404);
    expect((await M.post(`/api/data/sources/${csvId}/run`, { sql: "SELECT 1" })).status).toBe(404);
    expect((await M.patch(`/api/data/sources/${csvId}`, { workspace: true })).status).toBe(404);
    await A.json("PATCH", `/api/data/sources/${csvId}`, { workspace: true });
    const seen = (await M.json("GET", "/api/data/sources")).sources.find((s: any) => s.id === csvId);
    expect(seen.canChange).toBe(false);
    expect(
      (await M.json("POST", `/api/data/sources/${csvId}/run`, { sql: "SELECT count(*) FROM orders" })).rows,
    ).toEqual([[4]]);
    // A member may ask a shared source but not remove or unshare it.
    expect((await M.del(`/api/data/sources/${csvId}`)).status).toBe(403);
    expect((await M.patch(`/api/data/sources/${csvId}`, { workspace: false })).status).toBe(403);
    // Workspace B: not listed, and its id answers "not found" everywhere.
    expect((await B.json("GET", "/api/data/sources")).sources).toEqual([]);
    for (const [m, p, body] of [
      ["POST", `/api/data/sources/${csvId}/ask`, { question: "x" }],
      ["POST", `/api/data/sources/${csvId}/run`, { sql: "SELECT 1" }],
      ["POST", `/api/data/sources/${csvId}/tables`, {}],
      ["PATCH", `/api/data/sources/${csvId}`, { name: "mine now" }],
      ["DELETE", `/api/data/sources/${csvId}`, undefined],
    ] as const)
      expect((await B.req(m, p, body)).status, `${m} ${p}`).toBe(404);
    expect((await B.post("/api/data/questions", { sourceId: csvId, sql: "SELECT 1", question: "x" })).status).toBe(404);
  });

  it("saves a question as a page, and as a routine report the worker runs again", async () => {
    const a = await A.json("POST", `/api/data/sources/${csvId}/ask`, { question: "Total by customer?" });
    const once = await A.json(
      "POST",
      "/api/data/questions",
      { sourceId: csvId, question: "Total by customer?", sql: a.sql, title: "Customer totals" },
      201,
    );
    expect(once.when).toBeNull();
    const page = await A.json("GET", `/api/pages/${once.pageId}`);
    expect(page.page.title).toBe("Customer totals");
    expect(page.content).toContain("| customer | total |");
    expect(page.content).toContain("| Cedar | 300 |");
    expect(page.content).toContain("```sql");
    // Saved SQL is checked again: a write cannot be saved.
    expect(
      (await A.post("/api/data/questions", { sourceId: csvId, question: "x", sql: "DELETE FROM orders" })).status,
    ).toBe(400);
    expect(
      (
        await A.post("/api/data/questions", {
          sourceId: csvId,
          question: "x",
          sql: a.sql,
          schedule: { kind: "every", minutes: 5 },
        })
      ).status,
    ).toBe(400);

    const rep = await A.json(
      "POST",
      "/api/data/questions",
      {
        sourceId: csvId,
        question: "Total by customer?",
        sql: a.sql,
        title: "Weekly totals",
        schedule: { kind: "weekly", days: [1], time: "08:00" },
        timezone: "Africa/Nairobi",
      },
      201,
    );
    expect(rep.when).toMatch(/Monday.*08:00.*Africa\/Nairobi/);
    const listed = (await A.json("GET", "/api/data/questions")).questions;
    expect(listed.map((q: any) => q.title).sort()).toEqual(["Customer totals", "Weekly totals"]);
    expect(listed.find((q: any) => q.id === rep.id).nextRunAt).toBeTruthy();
    // Members see their own saved questions only.
    expect((await M.json("GET", "/api/data/questions")).questions).toEqual([]);
    expect((await M.post(`/api/data/questions/${rep.id}`)).status).toBe(404);

    // The worker's sweep: make the report due, run what is due, and the page has a second version.
    await owner.query("update data_questions set next_run_at = now() - interval '1 minute' where id = $1", [rep.id]);
    const ran = await runDueDataReports({
      db: getDb(saas.DATABASE_URL as string),
      storage: new LocalStorage(saas.STORAGE_DIR as string),
      mode: "saas",
    });
    expect(ran).toBe(1);
    const after = (await A.json("GET", "/api/data/questions")).questions.find((q: any) => q.id === rep.id);
    expect(after.lastRows).toBe(3);
    expect(after.lastError).toBeNull();
    expect(new Date(after.nextRunAt).getTime()).toBeGreaterThan(Date.now());
    expect((await A.json("GET", `/api/pages/${rep.pageId}`)).page.currentVersion).toBe(2);
    const log = (await A.json("GET", "/api/activity")).activity as any[];
    expect(log.some((l) => l.action === "data.report_run")).toBe(true);

    // Run now from the page, then remove: the schedule goes, the page stays.
    const again = await A.json("POST", `/api/data/questions/${rep.id}`);
    expect(again.rows).toHaveLength(3);
    expect((await A.json("GET", `/api/pages/${rep.pageId}`)).page.currentVersion).toBe(3);
    await A.del(`/api/data/questions/${rep.id}`);
    expect((await A.json("GET", "/api/data/questions")).questions).toHaveLength(1);
    expect((await A.get(`/api/pages/${rep.pageId}`)).status).toBe(200);
  });

  it("removing a source removes its file and its saved questions", async () => {
    await A.del(`/api/data/sources/${csvId}`);
    expect((await A.json("GET", "/api/data/questions")).questions).toEqual([]);
    expect((await A.post(`/api/data/sources/${csvId}/run`, { sql: "SELECT 1" })).status).toBe(404);
    const n = (await owner.query("select count(*)::int n from data_sources where id = $1", [csvId])).rows[0].n;
    expect(n).toBe(0);
  });
});
