/**
 * SQLite work for Ask → Data, always in a short-lived child process (node's built-in node:sqlite; no dependency).
 *
 * Why a child and not this process or a thread: SQLite runs a query synchronously inside native code, so a slow or
 * endless query (a huge cross join, a recursive CTE) would freeze the web server, and a thread running native code
 * cannot be stopped. A process can: when the time limit passes it is killed. A file a person uploaded is also
 * opened only there, so a damaged or hostile database file can at worst crash that child.
 *
 * The child gets no environment variables, opens the file read-only (for queries; sqliteAppend, a live page's form,
 * opens a file we built from an upload to add one row with bound values), turns on query_only and turns
 * off trusted_schema (functions in a file's own views and triggers are not trusted), prepares exactly one statement
 * and stops reading after the row limit.
 */
import { spawn } from "node:child_process";
import type { RawTable } from "./tabular";
import { type Cell, DataError, QUERY_LIMITS, type QueryResult, SCHEMA_LIMITS, type TableInfo } from "./types";

const CHILD = String.raw`
const { DatabaseSync } = require("node:sqlite");
const chunks = [];
process.stdin.on("data", (d) => chunks.push(d));
process.stdin.on("end", () => {
  const out = (o) => process.stdout.write(JSON.stringify(o), () => process.exit(0));
  try {
    const text = Buffer.concat(chunks).toString("utf8");
    const nl = text.indexOf("\n");
    const q = JSON.parse(nl === -1 ? text : text.slice(0, nl));
    const cell = (v) => {
      if (v === null || v === undefined) return null;
      if (typeof v === "bigint") return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
      if (typeof v === "number") return Number.isFinite(v) ? v : String(v);
      if (v instanceof Uint8Array) return "(" + v.byteLength + " bytes)";
      const s = String(v);
      return s.length > q.cellChars ? s.slice(0, q.cellChars) + "…" : s;
    };
    const ident = (s) => '"' + String(s).replace(/"/g, '""') + '"';
    if (q.op === "build") {
      const db = new DatabaseSync(q.file);
      db.exec("PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; BEGIN");
      let ins = null;
      let pos = nl + 1;
      while (pos < text.length) {
        let e = text.indexOf("\n", pos);
        if (e === -1) e = text.length;
        const line = text.slice(pos, e);
        pos = e + 1;
        if (!line) continue;
        const o = JSON.parse(line);
        if (o.t) {
          db.exec("CREATE TABLE " + ident(o.t) + " (" + o.cols.map((c) => ident(c.name) + " " + c.type).join(", ") + ")");
          ins = db.prepare("INSERT INTO " + ident(o.t) + " VALUES (" + o.cols.map(() => "?").join(", ") + ")");
        } else if (o.r && ins) {
          ins.run(...o.r.map((v) => (typeof v === "boolean" ? (v ? 1 : 0) : v)));
        }
      }
      db.exec("COMMIT");
      db.close();
      return out({ ok: true });
    }
    if (q.op === "append") {
      const db = new DatabaseSync(q.file);
      db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=3000");
      const t = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(q.table);
      if (!t) return out({ ok: false, error: "The table " + q.table + " is not in this file" });
      const cols = db.prepare("PRAGMA table_info(" + ident(q.table) + ")").all().map((c) => String(c.name));
      const names = Object.keys(q.row);
      const missing = names.find((n) => !cols.includes(n));
      if (missing) return out({ ok: false, error: "The table " + q.table + " has no column " + missing });
      db.prepare(
        "INSERT INTO " + ident(q.table) + " (" + names.map(ident).join(", ") + ") VALUES (" + names.map(() => "?").join(", ") + ")",
      ).run(...names.map((n) => q.row[n]));
      db.close();
      return out({ ok: true });
    }
    const db = new DatabaseSync(q.file, { readOnly: true });
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF");
    if (q.op === "schema") {
      const tables = [];
      const names = db
        .prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name LIMIT ?")
        .all(q.maxTables);
      for (const n of names) {
        let cols = [];
        try {
          cols = db.prepare("PRAGMA table_info(" + ident(n.name) + ")").all();
        } catch {}
        tables.push({
          name: String(n.name),
          columns: cols.slice(0, q.maxColumns).map((c) => ({ name: String(c.name), type: String(c.type || "").toUpperCase() || "TEXT" })),
        });
      }
      return out({ ok: true, tables });
    }
    const st = db.prepare(q.sql);
    if (typeof st.setReadBigInts === "function") st.setReadBigInts(true);
    const arrays = typeof st.setReturnArrays === "function";
    if (arrays) st.setReturnArrays(true);
    let columns = typeof st.columns === "function" ? st.columns().map((c) => String(c.name)) : null;
    const rows = [];
    let truncated = false;
    for (const r of st.iterate()) {
      if (rows.length >= q.maxRows) {
        truncated = true;
        break;
      }
      if (!columns) columns = Object.keys(r);
      const vals = arrays ? r : Object.values(r);
      rows.push(vals.slice(0, q.maxColumns).map(cell));
    }
    out({ ok: true, columns: (columns || []).slice(0, q.maxColumns), rows, truncated });
  } catch (e) {
    out({ ok: false, error: String((e && e.message) || e).slice(0, 500) });
  }
});
`;

const MAX_OUTPUT = 64 * 1024 * 1024;

function child<T>(header: Record<string, unknown>, body: string | null, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const p = spawn(process.execPath, ["--no-warnings", "--max-old-space-size=512", "-e", CHILD], {
      // No environment at all: nothing of the server's (keys, database URL) is visible to the child.
      env: {} as NodeJS.ProcessEnv,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      p.kill("SIGKILL");
      fn();
    };
    const timer = setTimeout(
      () =>
        finish(() =>
          reject(
            new DataError(
              `The query took longer than ${Math.round(timeoutMs / 1000)} seconds and was stopped`,
              "timeout",
            ),
          ),
        ),
      timeoutMs,
    );
    p.stdout.on("data", (d: Buffer) => {
      size += d.length;
      if (size > MAX_OUTPUT) return finish(() => reject(new DataError("The result is too large to show", "query")));
      chunks.push(d);
    });
    p.on("error", (e) => finish(() => reject(new DataError(`Could not open the file: ${e.message}`, "file"))));
    p.on("close", () =>
      finish(() => {
        try {
          const o = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { ok: boolean; error?: string } & T;
          if (!o.ok) reject(new DataError(o.error ?? "The query failed", "query"));
          else resolve(o);
        } catch {
          reject(new DataError("The file could not be read as a SQLite database", "file"));
        }
      }),
    );
    p.stdin.on("error", () => {});
    p.stdin.write(`${JSON.stringify(header)}\n`);
    if (body) p.stdin.write(body);
    p.stdin.end();
  });
}

export async function sqliteQuery(
  file: string,
  sql: string,
  limits: { rows?: number; timeoutMs?: number } = {},
): Promise<QueryResult> {
  const started = Date.now();
  const r = await child<{ columns: string[]; rows: Cell[][]; truncated: boolean }>(
    {
      op: "query",
      file,
      sql,
      maxRows: limits.rows ?? QUERY_LIMITS.rows,
      maxColumns: QUERY_LIMITS.columns,
      cellChars: QUERY_LIMITS.cellChars,
    },
    null,
    limits.timeoutMs ?? QUERY_LIMITS.timeoutMs,
  );
  return { columns: r.columns, rows: r.rows, truncated: r.truncated, ms: Date.now() - started };
}

export async function sqliteSchema(file: string): Promise<TableInfo[]> {
  const r = await child<{ tables: TableInfo[] }>(
    {
      op: "schema",
      file,
      maxTables: SCHEMA_LIMITS.tables,
      maxColumns: SCHEMA_LIMITS.columnsPerTable,
      cellChars: QUERY_LIMITS.cellChars,
    },
    null,
    QUERY_LIMITS.timeoutMs,
  );
  return r.tables;
}

/** Write tables read from a CSV or XLSX upload to a new SQLite file (which must not exist yet). */
export async function sqliteBuild(file: string, tables: RawTable[]): Promise<void> {
  const lines: string[] = [];
  for (const t of tables) {
    lines.push(JSON.stringify({ t: t.name, cols: t.columns }));
    for (const r of t.rows) lines.push(JSON.stringify({ r }));
  }
  await child<Record<string, never>>(
    { op: "build", file, cellChars: QUERY_LIMITS.cellChars },
    lines.join("\n"),
    120_000,
  );
}

/**
 * Add one row to a table of a file we built from an upload (a live page's form, apps/web/lib/server/live-pages.ts).
 * Column names must already exist in the table; values are bound, never put into the SQL.
 */
export async function sqliteAppend(
  file: string,
  table: string,
  row: Record<string, string | number | null>,
): Promise<void> {
  await child<Record<string, never>>(
    { op: "append", file, table, row, cellChars: QUERY_LIMITS.cellChars },
    null,
    QUERY_LIMITS.timeoutMs,
  );
}
