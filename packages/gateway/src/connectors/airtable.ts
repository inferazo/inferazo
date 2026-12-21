import type { ConnectorInstance, ToolDef, ToolResult } from "../types";
import type { BuiltinDeps, BuiltinFactory } from "./common";
import { httpCall } from "./oauth";
import type { BuiltinKind } from "./registry";
import { clampLimit, json, requireString } from "./tools";

/**
 * Airtable bases through the Airtable Web API (v0), with a personal access token the office makes. An optional list
 * of base ids limits the connector to those bases (on top of the token's own base list).
 *
 * Search is built from plain words over one field (SEARCH in a formula, the words escaped as a string), or a view;
 * the model never writes a formula itself. Writes (create, update, delete records, at most 10 per call) are offered
 * only with "Allow changes" on, and a bot's approval rules decide each one.
 */
const BASE = /^app[A-Za-z0-9]{14}$/;
const RECORD = /^rec[A-Za-z0-9]{14}$/;
const MAX_BATCH = 10;

const str = (description: string) => ({ type: "string", description });
const obj = (p: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties: p,
  required,
  additionalProperties: false,
});
const base = str("Base id (app…), from list_bases");
const table = str("Table name or id (tbl…), from list_tables");
const fields = {
  type: "object",
  description: 'Field names and values, e.g. {"Name": "Ana Reyes", "Status": "Open"}',
  additionalProperties: true,
};

export const AIRTABLE_TOOLS: ToolDef[] = [
  {
    name: "list_bases",
    access: "read",
    description: "List the Airtable bases this connector may use.",
    inputSchema: obj({}),
  },
  {
    name: "list_tables",
    access: "read",
    description: "List a base's tables with their fields (name and type).",
    inputSchema: obj({ base }, ["base"]),
  },
  {
    name: "search_records",
    access: "read",
    description:
      "Find records in a table: words looked for in one field (case-insensitive), or the records of a view. Neither lists the first records.",
    inputSchema: obj(
      {
        base,
        table,
        field: str("The field to look in (needed with query)"),
        query: str("Words to look for in that field"),
        view: str("A view name or id to read from"),
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
      ["base", "table"],
    ),
  },
  {
    name: "get_record",
    access: "read",
    description: "Read one record by its id (rec…).",
    inputSchema: obj({ base, table, id: str("Record id (rec…)") }, ["base", "table", "id"]),
  },
  {
    name: "create_records",
    access: "write",
    description: "Create up to 10 records in a table.",
    inputSchema: obj({ base, table, records: { type: "array", items: fields, minItems: 1, maxItems: MAX_BATCH } }, [
      "base",
      "table",
      "records",
    ]),
  },
  {
    name: "update_records",
    access: "write",
    description: "Change fields of up to 10 records (fields not named stay as they are).",
    inputSchema: obj(
      {
        base,
        table,
        records: {
          type: "array",
          minItems: 1,
          maxItems: MAX_BATCH,
          items: obj({ id: str("Record id (rec…)"), fields }, ["id", "fields"]),
        },
      },
      ["base", "table", "records"],
    ),
  },
  {
    name: "delete_records",
    access: "write",
    description: "Delete up to 10 records. Airtable keeps them in the base's trash for a while.",
    inputSchema: obj(
      { base, table, ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_BATCH } },
      ["base", "table", "ids"],
    ),
  },
];

/** A formula string literal: Airtable strings take backslash escapes, so \ and " are escaped. */
export function formulaString(s: string): string {
  return `"${s
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/[\r\n]+/g, " ")}"`;
}

/** A field reference {Name}: a name with braces in it can't be referenced safely, so it is refused. */
export function fieldRef(name: string): string {
  const n = name.trim();
  if (!n || n.length > 200 || /[{}\r\n]/.test(n)) throw new Error("Not a field name this connector can search");
  return `{${n}}`;
}

/** The allowed base ids from the settings (empty = whatever the token may reach). */
function allowedBases(config: Record<string, unknown>): string[] {
  return String(config.bases ?? "")
    .split(/[\s,;]+/)
    .filter(Boolean);
}

function fieldsOf(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("fields must be an object of name: value");
  const f = v as Record<string, unknown>;
  if (!Object.keys(f).length) throw new Error("Give at least one field");
  if (JSON.stringify(f).length > 100_000) throw new Error("The fields are too large");
  return f;
}

function listOf(args: Record<string, unknown>, key: string): unknown[] {
  const v = args[key];
  if (!Array.isArray(v) || !v.length) throw new Error(`${key} must be a list of 1 to ${MAX_BATCH}`);
  if (v.length > MAX_BATCH) throw new Error(`At most ${MAX_BATCH} records per call`);
  return v;
}

function recordId(v: unknown): string {
  const id = String(v ?? "").trim();
  if (!RECORD.test(id)) throw new Error(`Not an Airtable record id: ${id.slice(0, 40)}`);
  return id;
}

class Airtable implements ConnectorInstance {
  private readonly root: string;
  constructor(private readonly d: BuiltinDeps) {
    this.root = (d.env.AIRTABLE_API_BASE ?? "https://api.airtable.com/v0").replace(/\/+$/, "");
  }

  private api<T = any>(method: string, path: string, body?: unknown) {
    const token = this.d.secrets.token;
    if (typeof token !== "string" || !token)
      throw new Error("The access token is missing: set it up again in the wizard");
    return httpCall<T>(method, `${this.root}${path}`, body, {
      fetchFn: this.d.fetchFn,
      authorization: `Bearer ${token}`,
    });
  }

  private base(args: Record<string, unknown>): string {
    const b = requireString(args, "base").trim();
    if (!BASE.test(b)) throw new Error("A base id looks like app followed by 14 letters and digits");
    const allowed = allowedBases(this.d.config);
    if (allowed.length && !allowed.includes(b)) throw new Error(`Base ${b} is not one this connector may use`);
    return b;
  }

  private table(args: Record<string, unknown>): string {
    const t = requireString(args, "table").trim();
    if (t.length > 200) throw new Error("Table name too long");
    return encodeURIComponent(t);
  }

  async listTools() {
    return AIRTABLE_TOOLS;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    switch (name) {
      case "list_bases": {
        const r = await this.api<{ bases?: { id: string; name: string; permissionLevel?: string }[] }>(
          "GET",
          "/meta/bases",
        );
        const allowed = allowedBases(this.d.config);
        return json(
          (r.bases ?? [])
            .filter((b) => !allowed.length || allowed.includes(b.id))
            .map((b) => ({ id: b.id, name: b.name, permission: b.permissionLevel ?? "" })),
        );
      }
      case "list_tables": {
        const b = this.base(args);
        const r = await this.api<{
          tables?: { id: string; name: string; description?: string; fields?: { name: string; type: string }[] }[];
        }>("GET", `/meta/bases/${b}/tables`);
        return json(
          (r.tables ?? []).map((t) => ({
            id: t.id,
            name: t.name,
            ...(t.description ? { description: t.description } : {}),
            fields: (t.fields ?? []).slice(0, 100).map((f) => ({ name: f.name, type: f.type })),
          })),
        );
      }
      case "search_records": {
        const b = this.base(args);
        const t = this.table(args);
        const q = new URLSearchParams({ maxRecords: String(clampLimit(args.limit, 20)) });
        const words = typeof args.query === "string" ? args.query.trim().slice(0, 200) : "";
        if (words) {
          if (typeof args.field !== "string" || !args.field.trim()) throw new Error("Name the field to look in");
          q.set("filterByFormula", `SEARCH(LOWER(${formulaString(words)}), LOWER(${fieldRef(args.field)} & ""))`);
        }
        if (typeof args.view === "string" && args.view.trim()) q.set("view", args.view.trim().slice(0, 200));
        const r = await this.api<{ records?: { id: string; fields: Record<string, unknown> }[] }>(
          "GET",
          `/${b}/${t}?${q}`,
        );
        return json((r.records ?? []).map((x) => ({ id: x.id, ...x.fields })));
      }
      case "get_record": {
        const r = await this.api<{ id: string; createdTime?: string; fields: Record<string, unknown> }>(
          "GET",
          `/${this.base(args)}/${this.table(args)}/${recordId(args.id)}`,
        );
        return json({ id: r.id, created: r.createdTime, ...r.fields });
      }
      case "create_records": {
        const b = this.base(args);
        const t = this.table(args);
        const records = listOf(args, "records").map((f) => ({ fields: fieldsOf(f) }));
        const r = await this.api<{ records?: { id: string }[] }>("POST", `/${b}/${t}`, { records });
        return json({ created: (r.records ?? []).map((x) => x.id) });
      }
      case "update_records": {
        const b = this.base(args);
        const t = this.table(args);
        const records = listOf(args, "records").map((x) => {
          const o = (x ?? {}) as Record<string, unknown>;
          return { id: recordId(o.id), fields: fieldsOf(o.fields) };
        });
        const r = await this.api<{ records?: { id: string }[] }>("PATCH", `/${b}/${t}`, { records });
        return json({ updated: (r.records ?? []).map((x) => x.id) });
      }
      case "delete_records": {
        const b = this.base(args);
        const t = this.table(args);
        const ids = listOf(args, "ids").map(recordId);
        const q = new URLSearchParams();
        for (const id of ids) q.append("records[]", id);
        const r = await this.api<{ records?: { id: string; deleted?: boolean }[] }>("DELETE", `/${b}/${t}?${q}`);
        return json({ deleted: (r.records ?? []).filter((x) => x.deleted !== false).map((x) => x.id) });
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }
}

export const airtableConnector: BuiltinFactory = (d) => new Airtable(d);

export const AIRTABLE_KINDS: Record<string, BuiltinKind> = {
  airtable: {
    kind: "airtable",
    label: "Airtable",
    family: "data",
    auth: "token",
    saas: true,
    tools: AIRTABLE_TOOLS,
    defaultWriteTools: [],
    factory: airtableConnector,
    fields: [
      {
        key: "token",
        label: "Personal access token",
        secret: true,
        required: true,
        placeholder: "pat…",
        help: "Airtable → Builder hub → Personal access tokens",
      },
      {
        key: "bases",
        label: "Only these bases (optional)",
        placeholder: "appAbc123…, appDef456…",
        help: "Base ids, comma separated. Empty: every base the token was given.",
      },
    ],
    checkConfig: async (c) => {
      const bases = String(c.bases ?? "")
        .split(/[\s,;]+/)
        .filter(Boolean);
      for (const b of bases) if (!BASE.test(b)) throw new Error(`Not an Airtable base id: ${b}`);
      if (bases.length > 50) throw new Error("At most 50 bases");
      return bases.length ? { bases: bases.join(",") } : {};
    },
    writeSwitch: true,
    probe: { tool: "list_bases", args: {} },
    setup: {
      where: "airtable.com → Builder hub → Developers → Personal access tokens",
      steps: [
        "Create token, name it Inferazo.",
        "Add the scopes below, then under Access add only the bases bots should reach.",
        "Create token and copy it once; paste it here.",
      ],
      permissions: "data.records:read and schema.bases:read (and data.records:write only if bots may change records)",
      who: "Anyone with creator access to the bases",
      doc: "airtable.md",
    },
  },
};
