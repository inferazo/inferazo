/**
 * Reading an uploaded CSV or XLSX file into plain tables (Ask → Data). The tables are then written to a SQLite file
 * (sqlite.ts) so a question about an upload runs the same guarded, read-only way as one about a database.
 *
 * CSV: RFC 4180 quoting, the delimiter is guessed from the first lines (comma, semicolon, tab or pipe), a byte-order
 * mark is dropped, text that is not UTF-8 is read as Latin-1. XLSX: read with fflate and a few regular expressions
 * (no spreadsheet library): shared and inline strings, numbers, booleans, and dates (cells whose number format is a
 * date format become ISO dates). Formulas give their last saved value. The first non-empty row is the header.
 */
import { unzipSync } from "fflate";
import { type Cell, DataError, UPLOAD_LIMITS } from "./types";

export interface RawTable {
  name: string;
  columns: { name: string; type: "INTEGER" | "REAL" | "TEXT" }[];
  rows: Cell[][];
}

/** A table or column name people and the model can type without quoting: letters, digits and underscores. */
export function safeName(raw: string, fallback: string): string {
  let s = raw
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);
  if (!s) s = fallback;
  if (/^[0-9]/.test(s)) s = `${fallback.replace(/_?[0-9]+$/, "") || "c"}_${s}`;
  return s;
}

function unique(names: string[]): string[] {
  const seen = new Map<string, number>();
  return names.map((n) => {
    const k = seen.get(n) ?? 0;
    seen.set(n, k + 1);
    return k === 0 ? n : `${n}_${k + 1}`;
  });
}

const INT = /^-?(0|[1-9]\d{0,14})$/;
const REAL = /^-?(0|[1-9]\d{0,14})\.\d{1,10}$/;

/** Header row plus body rows of text to a typed table: a column is INTEGER or REAL only when every value is. */
export function buildTable(name: string, grid: (string | number | boolean | null)[][]): RawTable | null {
  const firstRow = grid.findIndex((r) => r.some((c) => c !== null && String(c).trim() !== ""));
  if (firstRow === -1) return null;
  const head = grid[firstRow] as (string | number | boolean | null)[];
  let width = head.length;
  while (width > 0 && (head[width - 1] === null || String(head[width - 1]).trim() === "")) width--;
  if (width === 0) return null;
  if (width > UPLOAD_LIMITS.columns)
    throw new DataError(`"${name}" has more than ${UPLOAD_LIMITS.columns} columns`, "file");
  const names = unique(head.slice(0, width).map((h, i) => safeName(h === null ? "" : String(h), `column_${i + 1}`)));
  const body = grid
    .slice(firstRow + 1)
    .filter((r) => r.slice(0, width).some((c) => c !== null && String(c).trim() !== ""));
  if (body.length > UPLOAD_LIMITS.rowsPerTable)
    throw new DataError(
      `"${name}" has more than ${UPLOAD_LIMITS.rowsPerTable.toLocaleString("en")} rows, which is the most an upload can hold`,
      "file",
    );
  const types: ("INTEGER" | "REAL" | "TEXT")[] = names.map(() => "INTEGER");
  let any = names.map(() => false);
  const norm = body.map((r) =>
    names.map((_, c) => {
      const v = r[c] ?? null;
      if (v === null) return null;
      if (typeof v === "string") {
        const t = v.trim();
        return t === "" ? null : t;
      }
      return v;
    }),
  );
  for (const r of norm) {
    r.forEach((v, c) => {
      if (v === null) return;
      any[c] = true;
      if (types[c] === "TEXT") return;
      if (typeof v === "number") {
        if (!Number.isInteger(v)) types[c] = "REAL";
        return;
      }
      if (typeof v === "boolean") {
        types[c] = "TEXT";
        return;
      }
      if (INT.test(v)) return;
      if (REAL.test(v)) types[c] = "REAL";
      else types[c] = "TEXT";
    });
  }
  any = any.map((a, c) => {
    if (!a) types[c] = "TEXT";
    return a;
  });
  const rows = norm.map((r) =>
    r.map((v, c) => {
      if (v === null) return null;
      if (types[c] === "TEXT") return typeof v === "string" ? v : String(v);
      return typeof v === "number" ? v : Number(v);
    }),
  );
  return { name, columns: names.map((n, c) => ({ name: n, type: types[c] as "INTEGER" | "REAL" | "TEXT" })), rows };
}

function decodeText(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^﻿/, "");
  } catch {
    return new TextDecoder("latin1").decode(bytes);
  }
}

function sniffDelimiter(text: string): string {
  const sample = text.split(/\r?\n/, 10).filter((l) => l.trim() !== "");
  let best = ",";
  let score = 0;
  for (const d of [",", ";", "\t", "|"]) {
    const counts = sample.map((l) => {
      let n = 0;
      let q = false;
      for (const ch of l) {
        if (ch === '"') q = !q;
        else if (ch === d && !q) n++;
      }
      return n;
    });
    const min = Math.min(...counts);
    if (min > 0 && min * 2 + (counts.every((c) => c === counts[0]) ? 1 : 0) > score) {
      score = min * 2 + (counts.every((c) => c === counts[0]) ? 1 : 0);
      best = d;
    }
  }
  return best;
}

export function parseCsv(text: string, delimiter = sniffDelimiter(text)): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  const n = text.length;
  for (let i = 0; i < n; i++) {
    const ch = text[i] as string;
    if (q) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else q = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"' && cell === "") q = true;
    else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      rows.push(row);
      row = [];
      if (rows.length > UPLOAD_LIMITS.rowsPerTable + 5)
        throw new DataError(
          `The file has more than ${UPLOAD_LIMITS.rowsPerTable.toLocaleString("en")} rows, which is the most an upload can hold`,
          "file",
        );
    } else cell += ch;
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

export function csvToTables(bytes: Uint8Array, filename: string): RawTable[] {
  const base = filename.replace(/\.[A-Za-z0-9]+$/, "");
  const t = buildTable(safeName(base, "data"), parseCsv(decodeText(bytes)));
  if (!t) throw new DataError("The file has no rows", "file");
  return [t];
}

// ---- XLSX ------------------------------------------------------------------------------------------------------

const xmlText = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replace(/&amp;/g, "&")
    .replace(/_x000D_/g, "");

const attr = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];

/** "<si>" or "<is>" content: every <t> run joined (phonetic runs skipped). */
function richText(inner: string): string {
  const noPh = inner.replace(/<rPh[\s\S]*?<\/rPh>/g, "");
  let out = "";
  for (const m of noPh.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>|<t(?:\s[^>]*)?\/>/g)) out += xmlText(m[1] ?? "");
  return out;
}

function colIndex(ref: string): number {
  let n = 0;
  for (const ch of ref) {
    const c = ch.charCodeAt(0);
    if (c < 65 || c > 90) break;
    n = n * 26 + (c - 64);
  }
  return n - 1;
}

const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 30, 36, 45, 46, 47, 50, 57]);

function isDateFormat(code: string): boolean {
  const bare = code.replace(/"[^"]*"/g, "").replace(/\[[^\]]*\]/g, "");
  return /[dmyhs]/i.test(bare) && !/^general$/i.test(bare.trim());
}

/** An Excel serial day number (1900 system, or 1904) as an ISO date, with the time when there is one. */
export function excelSerialToIso(serial: number, date1904 = false): string {
  const days = date1904 ? serial + 1462 : serial;
  const ms = Math.round((days - 25569) * 86_400_000);
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return String(serial);
  const iso = d.toISOString();
  return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso.slice(0, 19).replace("T", " ");
}

export function xlsxToTables(bytes: Uint8Array): RawTable[] {
  let total = 0;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, {
      filter: (f) => {
        const wanted =
          /^xl\/(workbook\.xml|sharedStrings\.xml|styles\.xml|_rels\/workbook\.xml\.rels|worksheets\/[^/]+\.xml)$/.test(
            f.name,
          );
        if (wanted) {
          total += f.originalSize;
          if (total > 300 * 1024 * 1024) throw new DataError("The spreadsheet is too large to read", "file");
        }
        return wanted;
      },
    });
  } catch (e) {
    if (e instanceof DataError) throw e;
    throw new DataError("That file could not be read as an Excel (.xlsx) spreadsheet", "file");
  }
  const read = (name: string) => {
    const f = files[name];
    return f ? new TextDecoder().decode(f) : null;
  };
  const workbook = read("xl/workbook.xml");
  if (!workbook) throw new DataError("That file could not be read as an Excel (.xlsx) spreadsheet", "file");
  const date1904 = /<workbookPr[^>]*\sdate1904="(1|true)"/.test(workbook);
  const rels = new Map<string, string>();
  for (const m of (read("xl/_rels/workbook.xml.rels") ?? "").matchAll(/<Relationship\s[^>]*>/g)) {
    const id = attr(m[0], "Id");
    const target = attr(m[0], "Target");
    if (id && target) rels.set(id, target.replace(/^\/xl\//, "").replace(/^\.?\//, ""));
  }
  const shared: string[] = [];
  for (const m of (read("xl/sharedStrings.xml") ?? "").matchAll(/<si>([\s\S]*?)<\/si>|<si\/>/g))
    shared.push(richText(m[1] ?? ""));
  // Which cell styles show a date.
  const styles = read("xl/styles.xml") ?? "";
  const custom = new Map<number, string>();
  for (const m of styles.matchAll(/<numFmt\s[^>]*>/g)) {
    const id = Number(attr(m[0], "numFmtId"));
    const code = attr(m[0], "formatCode");
    if (Number.isFinite(id) && code) custom.set(id, xmlText(code));
  }
  const dateStyle: boolean[] = [];
  const xfs = /<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles)?.[1] ?? "";
  for (const m of xfs.matchAll(/<xf\s[^>]*>/g)) {
    const id = Number(attr(m[0], "numFmtId") ?? 0);
    const code = custom.get(id);
    dateStyle.push(code ? isDateFormat(code) : BUILTIN_DATE_FORMATS.has(id));
  }

  const tables: RawTable[] = [];
  const used = new Set<string>();
  let k = 0;
  for (const m of workbook.matchAll(/<sheet\s[^>]*>/g)) {
    k++;
    if (tables.length >= UPLOAD_LIMITS.tables) break;
    const rid = attr(m[0], "r:id");
    const sheetName = xmlText(attr(m[0], "name") ?? `Sheet${k}`);
    const xml = read(`xl/${(rid && rels.get(rid)) || `worksheets/sheet${k}.xml`}`);
    if (!xml) continue;
    const grid: (string | number | boolean | null)[][] = [];
    let rowNo = 0;
    for (const r of xml.matchAll(/<row(\s[^>]*)?>([\s\S]*?)<\/row>/g)) {
      const rAttr = r[1] ? attr(r[1], "r") : undefined;
      rowNo = rAttr ? Number(rAttr) : rowNo + 1;
      if (rowNo > UPLOAD_LIMITS.rowsPerTable + 50)
        throw new DataError(
          `Sheet "${sheetName}" has more than ${UPLOAD_LIMITS.rowsPerTable.toLocaleString("en")} rows, which is the most an upload can hold`,
          "file",
        );
      const cells: (string | number | boolean | null)[] = [];
      let next = 0;
      for (const c of (r[2] ?? "").matchAll(/<c(\s[^>]*?)?(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const tag = c[1] ?? "";
        const ref = attr(tag, "r");
        const col = ref ? colIndex(ref) : next;
        next = col + 1;
        if (col < 0 || col >= UPLOAD_LIMITS.columns + 1) continue;
        const type = attr(tag, "t") ?? "n";
        const inner = c[2] ?? "";
        const v = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(inner)?.[1];
        let value: string | number | boolean | null = null;
        if (type === "inlineStr") value = richText(inner);
        else if (v === undefined || v === "") value = null;
        else if (type === "s") value = shared[Number(v)] ?? null;
        else if (type === "b") value = v === "1";
        else if (type === "str" || type === "e") value = type === "e" ? null : xmlText(v);
        else if (type === "d") value = xmlText(v);
        else {
          const num = Number(v);
          if (!Number.isFinite(num)) value = xmlText(v);
          else if (dateStyle[Number(attr(tag, "s") ?? -1)]) value = excelSerialToIso(num, date1904);
          else value = num;
        }
        while (cells.length < col) cells.push(null);
        cells[col] = value;
      }
      while (grid.length < rowNo - 1) grid.push([]);
      grid[rowNo - 1] = cells;
    }
    let name = safeName(sheetName, `sheet_${k}`);
    while (used.has(name)) name = `${name}_${k}`;
    const t = buildTable(name, grid);
    if (t) {
      used.add(name);
      tables.push(t);
    }
  }
  if (tables.length === 0) throw new DataError("The spreadsheet has no rows", "file");
  return tables;
}

export const SQLITE_MAGIC = "SQLite format 3\u0000";

export type UploadType = "csv" | "xlsx" | "sqlite";

/** What an uploaded file is, from its first bytes and its name (never from the browser's content type alone). */
export function sniffUpload(bytes: Uint8Array, filename: string): UploadType {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 16));
  if (head === SQLITE_MAGIC) return "sqlite";
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    if (/\.xlsx$/i.test(filename) || /\.xlsm$/i.test(filename)) return "xlsx";
    throw new DataError("Upload a CSV, an Excel .xlsx file or a SQLite database file", "file");
  }
  if (/\.(csv|tsv|txt)$/i.test(filename)) return "csv";
  if (/\.xls$/i.test(filename))
    throw new DataError("Old .xls files are not read. Save the workbook as .xlsx or CSV and upload that.", "file");
  throw new DataError("Upload a CSV, an Excel .xlsx file or a SQLite database file", "file");
}
