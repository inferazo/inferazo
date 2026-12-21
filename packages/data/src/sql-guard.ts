/**
 * The check every query passes before it reaches a connected database (Ask → Data). The model writes the SQL (and a
 * person may edit it), so it is treated as hostile text. Three layers, all of which must agree:
 *
 * 1. cleanSql(): our own small tokenizer removes comments and refuses anything whose string boundaries could be read
 *    differently by the database than by us (backslashes, Postgres dollar quotes, MySQL executable comments). What we
 *    checked is exactly the text that is sent. It also refuses a second statement, any statement that does not start
 *    with SELECT or WITH, write/DDL keywords anywhere outside quotes, and functions that read files, sleep, lock or
 *    reach other servers.
 * 2. The SQL parser (node-sql-parser, Apache-2.0) must parse it as exactly one SELECT, and no node of the tree may be
 *    a write or DDL statement (a data-modifying CTE, SELECT ... INTO, FOR UPDATE).
 * 3. The runner (run.ts) executes it in a read-only transaction with a statement timeout and a row limit, so a miss
 *    in 1 and 2 still cannot change data.
 */
import sqlParser from "node-sql-parser";

export type Dialect = "postgres" | "mysql" | "sqlite";

export class SqlRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SqlRefused";
  }
}

export const SQL_MAX_CHARS = 8000;

/** Whole-word keywords that never appear in a read-only query outside quotes. */
const DENY_WORDS = [
  "insert",
  "update",
  "delete",
  "merge",
  "upsert",
  "drop",
  "alter",
  "create",
  "truncate",
  "grant",
  "revoke",
  "copy",
  "call",
  "do",
  "execute",
  "prepare",
  "deallocate",
  "attach",
  "detach",
  "pragma",
  "vacuum",
  "reindex",
  "analyze",
  "load",
  "into",
  "lock",
  "unlock",
  "handler",
  "outfile",
  "dumpfile",
  "listen",
  "notify",
  "refresh",
  "cluster",
  "checkpoint",
  "discard",
  "reset",
  "savepoint",
  "commit",
  "rollback",
  "begin",
  "start",
  "declare",
  "fetch",
  "install",
  "uninstall",
  "shutdown",
  "kill",
  "flush",
  "rename",
  "comment",
  "share",
];

/**
 * Functions that read files, wait, take locks, change settings or reach other servers. A name ending in "_" (and the
 * few in DENY_PREFIX) is matched as a prefix, the rest exactly.
 */
const DENY_PREFIX = ["pg_sleep", "pg_advisory", "pg_try_advisory", "dblink", "query_to_xml"];
const DENY_FUNCTIONS = [
  "pg_read_",
  "pg_ls_",
  "pg_stat_file",
  "pg_sleep",
  "pg_terminate_backend",
  "pg_cancel_backend",
  "pg_reload_conf",
  "pg_rotate_logfile",
  "pg_advisory",
  "pg_try_advisory",
  "pg_logical_",
  "pg_replication_",
  "pg_create_",
  "pg_drop_",
  "pg_switch_",
  "pg_backup_",
  "pg_notify",
  "pg_file_",
  "lo_",
  "dblink",
  "set_config",
  "query_to_xml",
  "table_to_xml",
  "schema_to_xml",
  "database_to_xml",
  "cursor_to_xml",
  "xpath_table",
  "nextval",
  "setval",
  "txid_",
  "load_file",
  "sleep",
  "benchmark",
  "get_lock",
  "release_lock",
  "release_all_locks",
  "is_free_lock",
  "is_used_lock",
  "master_pos_wait",
  "source_pos_wait",
  "wait_for_executed_gtid_set",
  "sys_exec",
  "sys_eval",
  "load_extension",
  "readfile",
  "writefile",
  "edit",
  "fts3_tokenizer",
  "randomblob",
  "zeroblob",
];

interface Token {
  /** word: a bare identifier or keyword; quoted: a string or quoted identifier; sym: anything else. */
  kind: "word" | "quoted" | "sym";
  text: string;
}

/**
 * Split into tokens and return the text with every comment replaced by a space. Refuses text whose quoting we cannot
 * be sure the database reads as we do. Strings and quoted identifiers end only at their own quote; a doubled quote
 * stays inside.
 */
export function tokenize(sql: string, dialect: Dialect): { tokens: Token[]; text: string } {
  if (sql.includes("\\")) throw new SqlRefused("The query contains a backslash, which is not allowed here");
  if (sql.includes("\0")) throw new SqlRefused("The query contains a character that is not allowed");
  if (/\/\*\s*[!+M]/.test(sql)) throw new SqlRefused("Special comments are not allowed in a query");
  const tokens: Token[] = [];
  let text = "";
  let i = 0;
  const n = sql.length;
  const take = (kind: Token["kind"], j: number) => {
    const t = sql.slice(i, j);
    tokens.push({ kind, text: t });
    text += t;
    i = j;
  };
  while (i < n) {
    const c = sql[i] as string;
    const two = sql.slice(i, i + 2);
    if (/\s/.test(c)) {
      text += " ";
      i++;
      continue;
    }
    if (two === "--" || (c === "#" && dialect === "mysql")) {
      const e = sql.indexOf("\n", i);
      i = e === -1 ? n : e + 1;
      text += " ";
      continue;
    }
    if (two === "/*") {
      const e = sql.indexOf("*/", i + 2);
      if (e === -1) throw new SqlRefused("The query has a comment that never ends");
      i = e + 2;
      text += " ";
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      if (c === "`" && dialect === "postgres") throw new SqlRefused("Backticks are not used in Postgres queries");
      let j = i + 1;
      for (;;) {
        const e = sql.indexOf(c, j);
        if (e === -1) throw new SqlRefused("The query has a quote that never ends");
        if (sql[e + 1] === c) {
          j = e + 2;
          continue;
        }
        j = e + 1;
        break;
      }
      take("quoted", j);
      continue;
    }
    if (c === "$" && dialect === "postgres" && /^\$[A-Za-z_]*\$/.test(sql.slice(i, i + 64))) {
      throw new SqlRefused("Dollar-quoted text is not allowed in a query");
    }
    if (/[A-Za-z_\u0080-\uffff]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$\u0080-\uffff]/.test(sql[j] as string)) j++;
      take("word", j);
      continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < n && /[0-9A-Za-z_.]/.test(sql[j] as string)) j++;
      take("sym", j);
      continue;
    }
    take("sym", i + 1);
  }
  return { tokens, text };
}

function deniedFunction(w: string): boolean {
  return (
    DENY_PREFIX.some((f) => w.startsWith(f)) ||
    DENY_FUNCTIONS.some((f) => (f.endsWith("_") ? w.startsWith(f) : w === f))
  );
}

/** Column names that are also on the deny list: fine as a name, refused where they start a clause that writes or locks. */
function harmlessName(w: string, prev: string | undefined, next: string | undefined): boolean {
  if (w === "start") return next !== "transaction";
  if (w === "comment") return next !== "on";
  if (w === "share") return prev !== "for" && prev !== "in" && next !== "mode";
  return false;
}

/**
 * Layer 1. Returns the query with comments removed and trailing semicolons dropped: this exact text is what the
 * parser checks and what is run.
 */
export function cleanSql(sql: string, dialect: Dialect): string {
  if (typeof sql !== "string" || !sql.trim()) throw new SqlRefused("There is no query to run");
  if (sql.length > SQL_MAX_CHARS) throw new SqlRefused("The query is too long");
  const { tokens, text } = tokenize(sql, dialect);
  while (tokens.at(-1)?.text === ";") tokens.pop();
  if (tokens.length === 0) throw new SqlRefused("There is no query to run");
  if (tokens.some((t) => t.kind === "sym" && t.text === ";")) throw new SqlRefused("Only one query can run at a time");
  const first = tokens[0] as Token;
  if (first.kind !== "word" || !/^(select|with)$/i.test(first.text))
    throw new SqlRefused("Only SELECT queries can run here: this one would not just read data");
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k] as Token;
    if (t.kind !== "word") continue;
    const w = t.text.toLowerCase();
    const next = tokens[k + 1]?.text.toLowerCase();
    const prev = tokens[k - 1]?.text.toLowerCase();
    // A name right after a dot ("o.comment") is a column, not a keyword or a function we refuse.
    if (prev === ".") continue;
    if (next === "(" && deniedFunction(w))
      throw new SqlRefused(`The function ${t.text}() is not allowed in a query here`);
    if (DENY_WORDS.includes(w) && !harmlessName(w, prev, next))
      throw new SqlRefused(`Only queries that read data can run here ("${t.text.toUpperCase()}" is not allowed)`);
  }
  // Trailing semicolons are outside every quote (the last tokens were ";"), so trimming them here is exact.
  return text.replace(/[;\s]+$/, "").trim();
}

const WRITE_TYPES = new Set(["insert", "update", "delete", "replace", "create", "drop", "alter", "truncate"]);

const PARSER_DB: Record<Dialect, string> = { postgres: "postgresql", mysql: "mysql", sqlite: "sqlite" };

function walk(node: unknown, depth: number, visit: (o: Record<string, unknown>) => void): void {
  if (!node || typeof node !== "object" || depth > 200) return;
  if (Array.isArray(node)) {
    for (const x of node) walk(x, depth + 1, visit);
    return;
  }
  const o = node as Record<string, unknown>;
  visit(o);
  for (const v of Object.values(o)) walk(v, depth + 1, visit);
}

/** Layer 2: the parser must see exactly one SELECT, with no write hidden inside it. */
export function assertParsedSelect(clean: string, dialect: Dialect): void {
  const parser = new sqlParser.Parser();
  let ast: unknown;
  try {
    ast = parser.astify(clean, { database: PARSER_DB[dialect] });
  } catch {
    throw new SqlRefused("This query could not be checked, so it was not run. Try asking in a simpler way.");
  }
  const list = Array.isArray(ast) ? ast : [ast];
  if (list.length !== 1) throw new SqlRefused("Only one query can run at a time");
  const top = list[0] as Record<string, unknown>;
  if (top.type !== "select") throw new SqlRefused("Only SELECT queries can run here");
  walk(top, 0, (o) => {
    if (typeof o.type === "string" && WRITE_TYPES.has(o.type))
      throw new SqlRefused("Only queries that read data can run here");
    const into = o.into as { position?: unknown; keyword?: unknown; expr?: unknown } | null | undefined;
    if (into && typeof into === "object" && (into.position || into.keyword || into.expr))
      throw new SqlRefused("A query here cannot write its result anywhere (INTO is not allowed)");
    if (o.for_update || o.locking_read) throw new SqlRefused("A query here cannot lock rows");
  });
}

/** Both checks. Returns the exact text to run. */
export function checkReadOnlySql(sql: string, dialect: Dialect): string {
  const clean = cleanSql(sql, dialect);
  assertParsedSelect(clean, dialect);
  return clean;
}
