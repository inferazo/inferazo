/**
 * Running a query on a connected data source (Ask → Data). One door: runReadOnly(). It always passes the text
 * through checkReadOnlySql() first, and then, whatever that check thought:
 *
 * - Postgres: a READ ONLY transaction, statement_timeout and lock_timeout set for it, the query opened as a cursor
 *   (DECLARE ... CURSOR only accepts a query) and only the first rows fetched; then ROLLBACK and disconnect.
 * - MySQL / MariaDB: multiple statements off (the driver's default), LOCAL INFILE off, the session and the
 *   transaction READ ONLY, the server-side time limit set (MAX_EXECUTION_TIME, or max_statement_time on MariaDB),
 *   sql_select_limit set, and the connection dropped as soon as the row limit is passed.
 * - SQLite (an uploaded database, or the tables of an uploaded CSV/XLSX): a child process that opens the file
 *   read-only and is killed at the time limit (sqlite.ts).
 *
 * A timer on our side closes the connection if the server's own limit does not. Values come back as plain cells
 * (numbers, booleans, short text); long text is cut. On Inferazo Cloud the host is resolved once, must be a public
 * address, and the connection goes to that checked address with TLS (hosts.ts).
 */
import mysql from "mysql2";
import pg from "pg";
import { type PinnedHost, pinHost } from "./hosts";
import { checkReadOnlySql, type Dialect } from "./sql-guard";
import { sqliteQuery, sqliteSchema } from "./sqlite";
import {
  type Cell,
  DataError,
  type DbConn,
  QUERY_LIMITS,
  type QueryResult,
  SCHEMA_LIMITS,
  type TableInfo,
  toCell,
} from "./types";

export type SslMode = "off" | "require" | "verify";

export type Target =
  | { kind: "postgres" | "mysql"; conn: Omit<DbConn, "ssl"> & { ssl: SslMode }; mode: "saas" | "onprem" }
  | { kind: "sqlite"; file: string };

export interface RunLimits {
  rows?: number;
  timeoutMs?: number;
}

export const dialectOf = (kind: Target["kind"]): Dialect => kind;

function tls(ssl: SslMode, pinned: PinnedHost) {
  if (ssl === "off") return undefined;
  return { rejectUnauthorized: ssl === "verify", ...(pinned.servername ? { servername: pinned.servername } : {}) };
}

function connectMessage(e: unknown): string {
  const err = e as { code?: string; message?: string };
  const code = err.code ?? "";
  if (code === "ECONNREFUSED") return "The server refused the connection. Check the address and port.";
  if (code === "ETIMEDOUT" || code === "EHOSTUNREACH" || code === "ENETUNREACH" || /timeout/i.test(err.message ?? ""))
    return "The server did not answer in time. Check the address, the port and its firewall.";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "The server address could not be found.";
  if (code === "28P01" || code === "28000" || code === "ER_ACCESS_DENIED_ERROR")
    return "The database did not accept that user name and password.";
  if (code === "3D000" || code === "ER_BAD_DB_ERROR") return "There is no database with that name on the server.";
  if (/ssl|tls|certificate/i.test(err.message ?? ""))
    return `The encrypted connection could not be set up: ${(err.message ?? "").slice(0, 200)}`;
  return `Could not connect: ${(err.message ?? "unknown error").slice(0, 200)}`;
}

const stopped = (ms: number) =>
  new DataError(`The query took longer than ${Math.round(ms / 1000)} seconds and was stopped`, "timeout");

// ---- Postgres ----------------------------------------------------------------------------------------------------

const PG_NUMERIC = new Set([20, 21, 23, 26, 700, 701, 1700]);
const rawText = { getTypeParser: () => (v: string) => v };

async function pgSession<T>(
  t: Extract<Target, { kind: "postgres" | "mysql" }>,
  timeoutMs: number,
  fn: (c: pg.Client) => Promise<T>,
): Promise<T> {
  const pinned = await pinHost(t.conn.host, t.mode);
  const c = new pg.Client({
    host: pinned.address,
    port: t.conn.port,
    database: t.conn.database,
    user: t.conn.user,
    password: t.conn.password,
    ssl: tls(t.conn.ssl, pinned) ?? false,
    connectionTimeoutMillis: QUERY_LIMITS.connectMs,
    application_name: "inferazo-data",
  });
  c.on("error", () => {});
  try {
    await c.connect();
  } catch (e) {
    await c.end().catch(() => {});
    throw new DataError(connectMessage(e), "connect");
  }
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // The server's statement_timeout should have fired already; drop the connection so nothing keeps running for us.
      (c as unknown as { connection?: { stream?: { destroy(): void } } }).connection?.stream?.destroy();
      reject(stopped(timeoutMs));
    }, timeoutMs + 3000);
  });
  try {
    return await Promise.race([
      (async () => {
        await c.query("BEGIN TRANSACTION READ ONLY");
        await c.query(`SET LOCAL statement_timeout = ${Math.floor(timeoutMs)}`);
        await c.query("SET LOCAL lock_timeout = 3000");
        return await fn(c);
      })(),
      guard,
    ]);
  } catch (e) {
    if (e instanceof DataError) throw e;
    const err = e as { code?: string; message?: string };
    if (err.code === "57014") throw stopped(timeoutMs);
    if (err.code === "25006") throw new DataError("Only queries that read data can run here", "query");
    throw new DataError((err.message ?? "The query failed").slice(0, 500), "query");
  } finally {
    clearTimeout(timer);
    await c.query("ROLLBACK").catch(() => {});
    await c.end().catch(() => {});
  }
}

function pgCell(v: unknown, typeId: number): Cell {
  if (v === null || v === undefined) return null;
  const s = String(v);
  if (typeId === 16) return s === "t" || s === "true";
  if (PG_NUMERIC.has(typeId)) {
    const n = Number(s);
    if (Number.isFinite(n) && (typeId === 700 || typeId === 701 || s.length <= 15)) return n;
  }
  return toCell(s);
}

// ---- MySQL / MariaDB ---------------------------------------------------------------------------------------------

type MyConn = mysql.Connection;

function myQuery(c: MyConn, sql: string): Promise<unknown[][]> {
  return new Promise((resolve, reject) => {
    c.query({ sql, rowsAsArray: true }, (err, rows) => (err ? reject(err) : resolve(rows as unknown[][])));
  });
}

async function mySession<T>(
  t: Extract<Target, { kind: "postgres" | "mysql" }>,
  timeoutMs: number,
  fn: (c: MyConn) => Promise<T>,
): Promise<T> {
  const pinned = await pinHost(t.conn.host, t.mode);
  const ssl = tls(t.conn.ssl, pinned);
  const c = mysql.createConnection({
    host: pinned.address,
    port: t.conn.port,
    database: t.conn.database,
    user: t.conn.user,
    password: t.conn.password,
    ...(ssl ? { ssl } : {}),
    connectTimeout: QUERY_LIMITS.connectMs,
    multipleStatements: false,
    flags: ["-LOCAL_FILES"],
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: false,
    decimalNumbers: true,
    charset: "utf8mb4",
  });
  c.on("error", () => {});
  try {
    await new Promise<void>((resolve, reject) => c.connect((e) => (e ? reject(e) : resolve())));
  } catch (e) {
    c.destroy();
    throw new DataError(connectMessage(e), "connect");
  }
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      c.destroy();
      reject(stopped(timeoutMs));
    }, timeoutMs + 3000);
  });
  try {
    return await Promise.race([
      (async () => {
        // MySQL counts in milliseconds, MariaDB in seconds; each knows only its own variable.
        await myQuery(c, `SET SESSION MAX_EXECUTION_TIME = ${Math.floor(timeoutMs)}`).catch(() =>
          myQuery(c, `SET SESSION max_statement_time = ${Math.max(1, Math.floor(timeoutMs / 1000))}`),
        );
        await myQuery(c, "SET SESSION TRANSACTION READ ONLY");
        await myQuery(c, "START TRANSACTION READ ONLY");
        return await fn(c);
      })(),
      guard,
    ]);
  } catch (e) {
    if (e instanceof DataError) throw e;
    const err = e as { code?: string; errno?: number; message?: string };
    if (err.errno === 3024 || err.errno === 1969 || err.code === "ER_QUERY_TIMEOUT") throw stopped(timeoutMs);
    if (err.errno === 1792 || err.errno === 1290)
      throw new DataError("Only queries that read data can run here", "query");
    throw new DataError((err.message ?? "The query failed").slice(0, 500), "query");
  } finally {
    clearTimeout(timer);
    c.destroy();
  }
}

// ---- One door ----------------------------------------------------------------------------------------------------

/** Check, then run. `sql` may come straight from the model or a person. */
export async function runReadOnly(
  t: Target,
  sql: string,
  limits: RunLimits = {},
): Promise<QueryResult & { sql: string }> {
  const clean = checkReadOnlySql(sql, dialectOf(t.kind));
  const maxRows = Math.min(limits.rows ?? QUERY_LIMITS.rows, QUERY_LIMITS.rows);
  // DATA_QUERY_TIMEOUT_MS can only shorten the limit (the integration tests use 3 seconds).
  const envMs = Number(process.env.DATA_QUERY_TIMEOUT_MS) || QUERY_LIMITS.timeoutMs;
  const timeoutMs = Math.max(500, Math.min(limits.timeoutMs ?? QUERY_LIMITS.timeoutMs, QUERY_LIMITS.timeoutMs, envMs));
  const started = Date.now();
  if (t.kind === "sqlite") {
    const r = await sqliteQuery(t.file, clean, { rows: maxRows, timeoutMs });
    return { ...r, sql: clean };
  }
  if (t.kind === "postgres") {
    return pgSession(t, timeoutMs, async (c) => {
      await c.query(`DECLARE iz_data NO SCROLL CURSOR FOR ${clean}`);
      const r = await c.query({ text: `FETCH ${maxRows + 1} FROM iz_data`, rowMode: "array", types: rawText });
      const fields = r.fields.slice(0, QUERY_LIMITS.columns);
      const all = r.rows as unknown[][];
      return {
        columns: fields.map((f) => f.name),
        rows: all.slice(0, maxRows).map((row) => fields.map((f, i) => pgCell(row[i], f.dataTypeID))),
        truncated: all.length > maxRows,
        ms: Date.now() - started,
        sql: clean,
      };
    });
  }
  return mySession(t, timeoutMs, async (c) => {
    await myQuery(c, `SET SESSION sql_select_limit = ${maxRows + 1}`);
    return new Promise<QueryResult & { sql: string }>((resolve, reject) => {
      let columns: string[] = [];
      const rows: Cell[][] = [];
      let settled = false;
      const done = (truncated: boolean) => {
        if (settled) return;
        settled = true;
        resolve({ columns, rows, truncated, ms: Date.now() - started, sql: clean });
      };
      c.query({ sql: clean, rowsAsArray: true })
        .on("error", (e) => {
          if (!settled) {
            settled = true;
            reject(e);
          }
        })
        .on("fields", (f) => {
          columns = (f as unknown as { name: string }[]).slice(0, QUERY_LIMITS.columns).map((x) => x.name);
        })
        .on("result", (row) => {
          if (settled) return;
          if (rows.length >= maxRows) {
            // An explicit LIMIT above ours: stop reading and drop the connection.
            c.destroy();
            return done(true);
          }
          rows.push((row as unknown as unknown[]).slice(0, QUERY_LIMITS.columns).map((v) => toCell(v)));
        })
        .on("end", () => done(false));
    });
  });
}

function group(rows: { table: string; column: string; type: string }[]): TableInfo[] {
  const map = new Map<string, TableInfo>();
  for (const r of rows) {
    let t = map.get(r.table);
    if (!t) {
      if (map.size >= SCHEMA_LIMITS.tables) continue;
      t = { name: r.table, columns: [] };
      map.set(r.table, t);
    }
    if (t.columns.length < SCHEMA_LIMITS.columnsPerTable) t.columns.push({ name: r.column, type: r.type });
  }
  return [...map.values()];
}

/** The tables and columns a question may use. Also the connection test when a source is added. */
export async function loadSchema(t: Target): Promise<TableInfo[]> {
  if (t.kind === "sqlite") return sqliteSchema(t.file);
  if (t.kind === "postgres") {
    return pgSession(t, QUERY_LIMITS.timeoutMs, async (c) => {
      const r = await c.query({
        text: `select table_schema, table_name, column_name, data_type from information_schema.columns
               where table_schema not in ('pg_catalog', 'information_schema') and table_schema not like 'pg\\_%'
               order by table_schema, table_name, ordinal_position limit 30000`,
        rowMode: "array",
      });
      return group(
        (r.rows as string[][]).map(([s, tb, col, ty]) => ({
          table: s === "public" ? String(tb) : `${s}.${tb}`,
          column: String(col),
          type: String(ty),
        })),
      );
    });
  }
  return mySession(t, QUERY_LIMITS.timeoutMs, async (c) => {
    const rows = await myQuery(
      c,
      `select table_name, column_name, column_type from information_schema.columns
       where table_schema = database() order by table_name, ordinal_position limit 30000`,
    );
    return group(rows.map(([tb, col, ty]) => ({ table: String(tb), column: String(col), type: String(ty) })));
  });
}
