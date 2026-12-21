import type { ConnectorInstance, ToolDef, ToolResult } from "../types";
import type { BuiltinDeps, BuiltinFactory } from "./common";
import { apiCall } from "./oauth";
import type { BuiltinKind } from "./registry";
import { clampLimit, json, requireString } from "./tools";

/**
 * Google Sheets (Sheets API v4) with the office's own Google app, the same one Gmail and Drive use. Finding sheets goes
 * through Drive's file list (drive.metadata.readonly); reading needs spreadsheets.readonly, and writing (append, update,
 * clear, a new tab) the spreadsheets scope, asked for at sign-in only with "Allow changes" on. Values are written RAW:
 * a cell starting with "=" stays text, so a bot can't plant a formula (no IMPORTXML or HYPERLINK tricks).
 */
const str = (description: string) => ({ type: "string", description });
const obj = (p: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties: p,
  required,
  additionalProperties: false,
});
const spreadsheet = str("Spreadsheet id from find_spreadsheets (or the long id in its address)");
const range = str("A1 range, e.g. Sheet1!A1:D20, 'Q4 Sales'!B:B or a whole tab name");
const values = {
  type: "array",
  description: "Rows, each a list of cell values",
  items: { type: "array", items: { type: ["string", "number", "boolean"] } },
};

export const GOOGLE_SHEETS_TOOLS: ToolDef[] = [
  {
    name: "find_spreadsheets",
    access: "read",
    description: "Find spreadsheets by words in their name (empty: the most recently changed).",
    inputSchema: obj({ query: str("Words in the name"), limit: { type: "integer", minimum: 1, maximum: 50 } }),
  },
  {
    name: "read_sheet",
    access: "read",
    description: "A spreadsheet's title and its tabs with their sizes.",
    inputSchema: obj({ spreadsheet }, ["spreadsheet"]),
  },
  {
    name: "read_range",
    access: "read",
    description: "The values in a range (at most 500 rows and 10,000 cells).",
    inputSchema: obj({ spreadsheet, range }, ["spreadsheet", "range"]),
  },
  {
    name: "append_rows",
    access: "write",
    description: "Add rows after the last row of a table in the range.",
    inputSchema: obj({ spreadsheet, range, values }, ["spreadsheet", "range", "values"]),
  },
  {
    name: "update_range",
    access: "write",
    description: "Overwrite the cells of a range with these values.",
    inputSchema: obj({ spreadsheet, range, values }, ["spreadsheet", "range", "values"]),
  },
  {
    name: "delete_range_values",
    access: "write",
    description: "Empty the cells of a range (formatting stays).",
    inputSchema: obj({ spreadsheet, range }, ["spreadsheet", "range"]),
  },
  {
    name: "add_sheet",
    access: "write",
    description: "Add a new tab to a spreadsheet.",
    inputSchema: obj({ spreadsheet, title: str("Name of the new tab") }, ["spreadsheet", "title"]),
  },
];

const MAX_ROWS = 500;
const MAX_CELLS = 10_000;
const ID = /^[A-Za-z0-9_-]{20,100}$/;
const CELL = String.raw`\$?[A-Z]{1,3}\$?\d{0,7}|\$?\d{1,7}`;
const TAB = String.raw`'(?:[^']|''){1,100}'|[\p{L}\p{N}_.]{1,100}`;
const A1 = new RegExp(`^(?:(?:${TAB})!)?(?:${CELL})(?::(?:${CELL}))?$|^(?:${TAB})$`, "u");

function sheetId(args: Record<string, unknown>): string {
  let id = requireString(args, "spreadsheet").trim();
  const m = /\/spreadsheets\/d\/([A-Za-z0-9_-]+)/.exec(id);
  if (m?.[1]) id = m[1];
  if (!ID.test(id)) throw new Error("Not a spreadsheet id: use find_spreadsheets");
  return encodeURIComponent(id);
}

export function a1Range(args: Record<string, unknown>): string {
  const r = requireString(args, "range").trim();
  if (r.length > 220 || !A1.test(r)) throw new Error(`Not an A1 range: ${r} (e.g. Sheet1!A1:D20)`);
  return encodeURIComponent(r);
}

function rows(args: Record<string, unknown>): (string | number | boolean)[][] {
  const v = args.values;
  if (!Array.isArray(v) || !v.length) throw new Error("values must be a list of rows");
  if (v.length > 1000) throw new Error("At most 1,000 rows at a time");
  let cells = 0;
  return v.map((row) => {
    if (!Array.isArray(row)) throw new Error("Each row must be a list of cell values");
    cells += row.length;
    if (cells > MAX_CELLS) throw new Error("At most 10,000 cells at a time");
    return row.map((c) => {
      if (c === null || c === undefined) return "";
      if (typeof c === "object") throw new Error("A cell is a plain value");
      return typeof c === "string" ? c.slice(0, 50_000) : (c as number | boolean);
    });
  });
}

class GoogleSheets implements ConnectorInstance {
  private readonly base: string;
  constructor(private readonly d: BuiltinDeps) {
    this.base = `${(d.env.GOOGLE_SHEETS_API_BASE ?? "https://sheets.googleapis.com").replace(/\/+$/, "")}/v4/spreadsheets`;
  }
  private api<T = any>(method: string, p: string, body?: unknown) {
    return apiCall<T>(this.d.tokens!, method, `${this.base}${p}`, body, { fetchFn: this.d.fetchFn });
  }

  async listTools() {
    return GOOGLE_SHEETS_TOOLS;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    switch (name) {
      case "find_spreadsheets": {
        const w = typeof args.query === "string" ? args.query.trim().slice(0, 100) : "";
        const esc = w.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
        const q = new URLSearchParams({
          q: `mimeType='application/vnd.google-apps.spreadsheet' and trashed=false${w ? ` and name contains '${esc}'` : ""}`,
          pageSize: String(clampLimit(args.limit, 20)),
          orderBy: "modifiedTime desc",
          fields: "files(id,name,modifiedTime,webViewLink)",
        });
        const r = await apiCall<{ files?: any[] }>(
          this.d.tokens!,
          "GET",
          `${this.d.endpoints.googleApi}/drive/v3/files?${q}`,
          undefined,
          { fetchFn: this.d.fetchFn },
        );
        return json(
          (r.files ?? []).map((f) => ({ id: f.id, name: f.name, modified: f.modifiedTime, link: f.webViewLink })),
        );
      }
      case "read_sheet": {
        const fields = "spreadsheetId,properties.title,sheets.properties(sheetId,title,gridProperties)";
        const r = await this.api<any>("GET", `/${sheetId(args)}?fields=${encodeURIComponent(fields)}`);
        return json({
          id: r.spreadsheetId,
          title: r.properties?.title ?? "",
          tabs: (r.sheets ?? []).map((s: any) => ({
            id: s.properties?.sheetId,
            title: s.properties?.title,
            rows: s.properties?.gridProperties?.rowCount,
            columns: s.properties?.gridProperties?.columnCount,
          })),
        });
      }
      case "read_range": {
        const r = await this.api<{ range?: string; values?: unknown[][] }>(
          "GET",
          `/${sheetId(args)}/values/${a1Range(args)}?majorDimension=ROWS`,
        );
        const all = r.values ?? [];
        const out: unknown[][] = [];
        let cells = 0;
        for (const row of all) {
          if (out.length >= MAX_ROWS || cells + row.length > MAX_CELLS) break;
          out.push(row);
          cells += row.length;
        }
        return json({
          range: r.range,
          values: out,
          ...(out.length < all.length
            ? { note: `Showing ${out.length} of ${all.length} rows; read a smaller range.` }
            : {}),
        });
      }
      case "append_rows": {
        const v = rows(args);
        const r = await this.api<{ updates?: { updatedRange?: string; updatedRows?: number } }>(
          "POST",
          `/${sheetId(args)}/values/${a1Range(args)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
          { majorDimension: "ROWS", values: v },
        );
        return json({ appended: r.updates?.updatedRows ?? v.length, range: r.updates?.updatedRange });
      }
      case "update_range": {
        const v = rows(args);
        const range = a1Range(args);
        const r = await this.api<{ updatedRange?: string; updatedCells?: number }>(
          "PUT",
          `/${sheetId(args)}/values/${range}?valueInputOption=RAW`,
          { range: decodeURIComponent(range), majorDimension: "ROWS", values: v },
        );
        return json({ updated: r.updatedCells ?? 0, range: r.updatedRange });
      }
      case "delete_range_values": {
        const r = await this.api<{ clearedRange?: string }>(
          "POST",
          `/${sheetId(args)}/values/${a1Range(args)}:clear`,
          {},
        );
        return json({ cleared: r.clearedRange ?? decodeURIComponent(a1Range(args)) });
      }
      case "add_sheet": {
        const title = requireString(args, "title").trim();
        // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters in names
        if (title.length > 100 || /[\u0000-\u001f[\]*?/\\:]/.test(title)) throw new Error("Not an allowed tab name");
        const r = await this.api<{ replies?: { addSheet?: { properties?: { sheetId?: number; title?: string } } }[] }>(
          "POST",
          `/${sheetId(args)}:batchUpdate`,
          { requests: [{ addSheet: { properties: { title } } }] },
        );
        const p = r.replies?.[0]?.addSheet?.properties;
        return json({ added: { id: p?.sheetId, title: p?.title ?? title } });
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }
}

export const googleSheetsConnector: BuiltinFactory = (d) => new GoogleSheets(d);

const G = "https://www.googleapis.com/auth/";
export function googleSheetsScopes(config: Record<string, unknown>): string[] {
  return [config.allowWrite === true ? `${G}spreadsheets` : `${G}spreadsheets.readonly`, `${G}drive.metadata.readonly`];
}

export const GOOGLE_SHEETS_KINDS: Record<string, BuiltinKind> = {
  google_sheets: {
    kind: "google_sheets",
    label: "Google Sheets",
    family: "data",
    auth: "oauth",
    provider: "google",
    saas: true,
    tools: GOOGLE_SHEETS_TOOLS,
    defaultWriteTools: [],
    factory: googleSheetsConnector,
    scopes: googleSheetsScopes,
    writeSwitch: true,
    probe: { tool: "find_spreadsheets", args: { limit: 1 } },
    setup: {
      where: "console.cloud.google.com → the office's Inferazo project → APIs & Services",
      steps: [
        "Library → enable the Google Sheets API (and the Google Drive API, used to find sheets).",
        "OAuth consent screen (Internal) → Data access → add the scopes below.",
        "Connect Google Sheets here and sign in with the account that can open the sheets.",
      ],
      permissions:
        "spreadsheets.readonly and drive.metadata.readonly (spreadsheets instead of spreadsheets.readonly only if bots may change sheets)",
      who: "A Google Workspace super admin (the project owner)",
      doc: "google-sheets.md",
    },
  },
};
