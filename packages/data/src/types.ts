export type SourceKind = "postgres" | "mysql" | "sqlite" | "upload";

export interface DbConn {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  /** Encrypt the connection (and check the server's certificate). */
  ssl: boolean;
}

export interface ColumnInfo {
  name: string;
  type: string;
}
export interface TableInfo {
  name: string;
  columns: ColumnInfo[];
}

export type Cell = string | number | boolean | null;

export interface QueryResult {
  columns: string[];
  rows: Cell[][];
  /** More rows matched than were returned. */
  truncated: boolean;
  ms: number;
}

/** Limits on every query, whoever wrote it. */
export const QUERY_LIMITS = {
  /** Rows returned to the page. */
  rows: 1000,
  /** The database stops the query after this long. */
  timeoutMs: 15_000,
  /** A longer text value is cut (and marked with an ellipsis). */
  cellChars: 2000,
  /** Most columns in a result. */
  columns: 100,
  connectMs: 8000,
} as const;

/** Limits on what the schema lookup reads and what an upload may hold. */
export const SCHEMA_LIMITS = { tables: 300, columnsPerTable: 150 } as const;
export const UPLOAD_LIMITS = { bytes: 25 * 1024 * 1024, rowsPerTable: 200_000, columns: 200, tables: 30 } as const;

export class DataError extends Error {
  constructor(
    message: string,
    /** connect: could not reach or sign in; query: the database refused or stopped the query. */
    readonly kind: "connect" | "query" | "timeout" | "file",
  ) {
    super(message);
    this.name = "DataError";
  }
}

/** A value as the page shows it: numbers and booleans as they are, everything else as short text. */
export function toCell(v: unknown, max: number = QUERY_LIMITS.cellChars): Cell {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : String(v);
  if (typeof v === "boolean") return v;
  if (typeof v === "bigint") return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  let s: string;
  if (v instanceof Date) s = Number.isNaN(v.getTime()) ? "" : v.toISOString().replace(/T00:00:00\.000Z$/, "");
  else if (v instanceof Uint8Array) s = `(${v.byteLength} bytes)`;
  else if (typeof v === "object") {
    try {
      s = JSON.stringify(v);
    } catch {
      s = String(v);
    }
  } else s = String(v);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
