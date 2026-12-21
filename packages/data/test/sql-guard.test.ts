import { describe, expect, it } from "vitest";
import { checkReadOnlySql, cleanSql, type Dialect, SqlRefused } from "../src/sql-guard";

const ok = (sql: string, d: Dialect = "postgres") => checkReadOnlySql(sql, d);
const refused = (sql: string, d: Dialect = "postgres") => {
  try {
    checkReadOnlySql(sql, d);
  } catch (e) {
    if (e instanceof SqlRefused) return e.message;
    throw e;
  }
  return null;
};

describe("read-only SQL guard", () => {
  it("lets ordinary reporting queries through, on each database", () => {
    expect(ok("SELECT customer, SUM(total) AS total FROM orders GROUP BY customer ORDER BY 2 DESC LIMIT 10;")).toBe(
      "SELECT customer, SUM(total) AS total FROM orders GROUP BY customer ORDER BY 2 DESC LIMIT 10",
    );
    ok(
      "WITH m AS (SELECT date_trunc('month', created_at)::date AS month, total FROM orders) SELECT month, sum(total) FROM m GROUP BY 1 ORDER BY 1",
    );
    ok("SELECT o.id, c.name FROM orders o JOIN customers c ON c.id = o.customer_id WHERE c.name ILIKE '%smith%'");
    ok("SELECT `name`, COUNT(*) AS n FROM `orders` WHERE status = 'paid' GROUP BY `name`", "mysql");
    ok('SELECT "name", count(*) AS n FROM orders WHERE total > 10.5 GROUP BY 1', "sqlite");
    ok("SELECT strftime('%Y-%m', created_at) AS month, sum(total) FROM orders GROUP BY 1", "sqlite");
    // Words on the deny list are fine inside quotes and as column names after a dot.
    ok(
      "SELECT note FROM orders WHERE note = 'please delete; drop table x' AND o.comment IS NULL".replace(
        "o.",
        "orders.",
      ),
    );
    ok('SELECT "update", start FROM events');
  });

  it("removes comments, so what was checked is what runs", () => {
    expect(ok("SELECT 1 -- the answer\n")).toBe("SELECT 1");
    expect(ok("SELECT /* hi */ 2")).toBe("SELECT   2");
    expect(cleanSql("SELECT 1 # note", "mysql")).toBe("SELECT 1");
  });

  it("refuses anything that is not a single SELECT", () => {
    for (const sql of [
      "DROP TABLE orders",
      "DELETE FROM orders",
      "UPDATE orders SET total = 0",
      "INSERT INTO orders VALUES (1)",
      "TRUNCATE orders",
      "CREATE TABLE x AS SELECT * FROM orders",
      "ALTER TABLE orders ADD COLUMN x int",
      "GRANT ALL ON orders TO public",
      "COPY orders TO '/tmp/x'",
      "COPY (SELECT * FROM orders) TO PROGRAM 'curl evil.example'",
      "SET statement_timeout = 0",
      "EXPLAIN ANALYZE DELETE FROM orders",
      "VACUUM",
      "CALL wipe()",
      "DO $$ BEGIN DELETE FROM orders; END $$",
      "BEGIN; DELETE FROM orders; COMMIT",
      "",
      "   ",
    ])
      expect(refused(sql), sql).not.toBeNull();
    expect(refused("PRAGMA writable_schema = 1", "sqlite")).not.toBeNull();
    expect(refused("ATTACH DATABASE '/etc/passwd' AS p", "sqlite")).not.toBeNull();
    expect(refused("REPLACE INTO orders VALUES (1)", "mysql")).not.toBeNull();
    expect(refused("LOAD DATA LOCAL INFILE '/etc/passwd' INTO TABLE t", "mysql")).not.toBeNull();
    expect(refused("SHOW GRANTS", "mysql")).not.toBeNull();
  });

  it("refuses a second statement however it is hidden", () => {
    for (const sql of [
      "SELECT 1; DROP TABLE orders",
      "SELECT 1;DELETE FROM orders;",
      "SELECT 1 /* x */ ; UPDATE orders SET total = 0",
      "SELECT 'a''b'; DROP TABLE orders --'",
      "SELECT 1; SELECT 2",
    ])
      expect(refused(sql), sql).toMatch(/one query|read data/);
  });

  it("refuses text whose quoting the database could read differently", () => {
    // A backslash-escaped quote ends the string in Postgres but not in MySQL: neither gets the chance.
    expect(refused("SELECT 'a\\'; DROP TABLE orders; --'")).toMatch(/backslash/);
    expect(refused("SELECT 'a\\'; DROP TABLE orders; --'", "mysql")).toMatch(/backslash/);
    expect(refused("SELECT $$x$$; DROP TABLE orders")).toMatch(/Dollar/);
    expect(refused("SELECT $tag$ ; $tag$")).toMatch(/Dollar/);
    // MySQL runs the inside of /*! ... */ comments.
    expect(refused("SELECT 1 /*! ; DROP TABLE orders */", "mysql")).toMatch(/Special comments/);
    expect(refused("SELECT 1 /*!50000 INTO OUTFILE '/tmp/x' */", "mysql")).toMatch(/Special comments/);
    expect(refused("SELECT 'never ends")).toMatch(/never ends/);
    expect(refused("SELECT 1 /* never ends")).toMatch(/never ends/);
    expect(refused("SELECT 1\u0000; DROP TABLE x")).not.toBeNull();
  });

  it("refuses writes hidden inside a SELECT", () => {
    for (const sql of [
      "WITH gone AS (DELETE FROM orders RETURNING *) SELECT * FROM gone",
      "WITH up AS (UPDATE orders SET total = 0 RETURNING *) SELECT count(*) FROM up",
      "WITH ins AS (INSERT INTO orders (id) VALUES (1) RETURNING id) SELECT * FROM ins",
      "SELECT * INTO copy_of_orders FROM orders",
      "SELECT * FROM orders FOR UPDATE",
      "SELECT * FROM orders FOR SHARE",
    ])
      expect(refused(sql), sql).not.toBeNull();
    expect(refused("SELECT * FROM orders INTO OUTFILE '/tmp/orders.csv'", "mysql")).not.toBeNull();
    expect(refused("SELECT * FROM orders INTO DUMPFILE '/tmp/x'", "mysql")).not.toBeNull();
    expect(refused("SELECT * FROM orders LOCK IN SHARE MODE", "mysql")).not.toBeNull();
  });

  it("refuses functions that read files, wait, lock or reach other servers", () => {
    for (const sql of [
      "SELECT pg_read_file('/etc/passwd')",
      "SELECT pg_read_binary_file('/etc/passwd')",
      "SELECT * FROM pg_ls_dir('/')",
      "SELECT lo_import('/etc/passwd')",
      "SELECT lo_export(1, '/tmp/x')",
      "SELECT pg_sleep(600)",
      "SELECT PG_SLEEP_FOR('10 minutes')",
      "SELECT set_config('statement_timeout', '0', false)",
      "SELECT * FROM dblink('host=10.0.0.5', 'select 1') AS t(x int)",
      "SELECT dblink_exec('dbname=x', 'drop table y')",
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity",
      "SELECT pg_advisory_lock(1)",
      "SELECT query_to_xml('delete from orders', true, true, '')",
      "SELECT nextval('orders_id_seq')",
    ])
      expect(refused(sql), sql).toMatch(/not allowed/);
    expect(refused("SELECT LOAD_FILE('/etc/passwd')", "mysql")).toMatch(/not allowed/);
    expect(refused("SELECT SLEEP(100)", "mysql")).toMatch(/not allowed/);
    expect(refused("SELECT BENCHMARK(1000000000, MD5('a'))", "mysql")).toMatch(/not allowed/);
    expect(refused("SELECT GET_LOCK('x', 100)", "mysql")).toMatch(/not allowed/);
    expect(refused("SELECT load_extension('/tmp/evil.so')", "sqlite")).toMatch(/not allowed/);
    expect(refused("SELECT readfile('/etc/passwd')", "sqlite")).toMatch(/not allowed/);
    expect(refused("SELECT writefile('/tmp/x', 'y')", "sqlite")).toMatch(/not allowed/);
  });

  it("refuses what the parser cannot read, and overlong text", () => {
    expect(refused("SELECT FROM WHERE (((")).toMatch(/could not be checked/);
    expect(refused(`SELECT ${"1,".repeat(5000)}1`)).toMatch(/too long/);
  });
});
