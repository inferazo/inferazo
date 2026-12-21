import type { ConnectorInstance, ToolDef, ToolResult } from "../types";
import type { BuiltinDeps, BuiltinFactory } from "./common";
import { apiCall } from "./oauth";
import type { BuiltinKind } from "./registry";
import { clampLimit, clip, json, requireString } from "./tools";

/**
 * Salesforce records through the Salesforce REST API, signed in with the office's own Connected App (or External
 * Client App): OAuth with PKCE, scopes api + refresh_token. Calls go to the org's instance URL, which Salesforce
 * returns with every token (oauth.ts checks it is on salesforce.com / force.com).
 *
 * The model never writes SOQL or SOSL: search_records builds the query from words (SOSL, every reserved character
 * escaped) or from field = value pairs on one object (SOQL, names checked, values escaped as string literals).
 * Writes are offered only with "Allow changes" on; a bot's approval rules decide each one.
 */
export const SF_API_VERSION = "v61.0";
const OBJECT = /^[A-Za-z][A-Za-z0-9_]{0,79}$/;
const FIELD = /^[A-Za-z][A-Za-z0-9_]{0,79}(\.[A-Za-z][A-Za-z0-9_]{0,79})?$/;
const ID = /^[A-Za-z0-9]{15}([A-Za-z0-9]{3})?$/;

/** What a word search returns, per object, and the fields read by default in a field search. */
const SEARCHED: Record<string, string[]> = {
  Account: ["Id", "Name", "Industry", "Phone", "Website"],
  Contact: ["Id", "Name", "Email", "Phone", "AccountId"],
  Lead: ["Id", "Name", "Email", "Company", "Status"],
  Opportunity: ["Id", "Name", "StageName", "Amount", "CloseDate", "AccountId"],
  Case: ["Id", "CaseNumber", "Subject", "Status", "Priority", "AccountId"],
};

const str = (description: string) => ({ type: "string", description });
const obj = (p: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties: p,
  required,
  additionalProperties: false,
});
const object = str("Object API name, e.g. Account, Contact, Lead, Opportunity, Case or a custom one (…__c)");
const recId = str("Record id (15 or 18 characters)");
const fields = {
  type: "object",
  description: 'Field API names and values, e.g. {"LastName": "Reyes", "Email": "a@b.example"}',
  additionalProperties: { type: ["string", "number", "boolean", "null"] },
};

export const SALESFORCE_TOOLS: ToolDef[] = [
  {
    name: "search_records",
    access: "read",
    description:
      "Find records: words across accounts, contacts, leads, opportunities and cases; or, with object and where, records of one object whose fields equal the given values.",
    inputSchema: obj({
      query: str("Words to look for (searches the five common objects)"),
      object,
      where: {
        type: "object",
        description: 'Field = value pairs, all must match, e.g. {"StageName": "Prospecting"}',
        additionalProperties: { type: ["string", "number", "boolean", "null"] },
      },
      fields: { type: "array", items: { type: "string" }, maxItems: 30, description: "Fields to return" },
      limit: { type: "integer", minimum: 1, maximum: 50 },
    }),
  },
  {
    name: "get_record",
    access: "read",
    description: "Read one record with all its fields.",
    inputSchema: obj({ object, id: recId }, ["object", "id"]),
  },
  {
    name: "describe_object",
    access: "read",
    description: "List an object's fields (API name, label, type, whether it can be set; picklist values).",
    inputSchema: obj({ object }, ["object"]),
  },
  {
    name: "create_record",
    access: "write",
    description: "Create a record of an object with the given fields.",
    inputSchema: obj({ object, fields }, ["object", "fields"]),
  },
  {
    name: "update_record",
    access: "write",
    description: "Change fields of a record.",
    inputSchema: obj({ object, id: recId, fields }, ["object", "id", "fields"]),
  },
  {
    name: "delete_record",
    access: "write",
    description: "Delete a record. Salesforce keeps it in the Recycle Bin for 15 days.",
    inputSchema: obj({ object, id: recId }, ["object", "id"]),
  },
  {
    name: "add_task",
    access: "write",
    description:
      "Log a completed activity (a Task) on a record: a call, a meeting or a note. Contacts and leads are the Name, other records the Related To.",
    inputSchema: obj(
      { object, id: recId, subject: str("Short title, e.g. Call with Ana"), body: str("What happened, plain text") },
      ["object", "id", "subject"],
    ),
  },
];

function objectOf(args: Record<string, unknown>, key = "object"): string {
  const o = String(args[key] ?? "").trim();
  if (!OBJECT.test(o)) throw new Error("Not a Salesforce object name");
  return o;
}

function idOf(args: Record<string, unknown>): string {
  const id = requireString(args, "id").trim();
  if (!ID.test(id)) throw new Error("A Salesforce id has 15 or 18 letters and digits");
  return id;
}

function fieldName(f: unknown): string {
  const n = String(f ?? "").trim();
  if (!FIELD.test(n)) throw new Error(`Not a Salesforce field name: ${n.slice(0, 80)}`);
  return n;
}

/** A SOQL string literal: backslash and quote escaped, so a value can never end the string. */
export function soqlString(v: string): string {
  return `'${v
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")}'`;
}

function soqlValue(v: unknown): string {
  if (v === null) return "null";
  if (typeof v === "boolean") return String(v);
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v === "string") return soqlString(v.slice(0, 1000));
  throw new Error("where values must be text, numbers, true/false or null");
}

/** SOSL words in FIND {…}: every reserved character backslash-escaped (Salesforce's SOSL reference). */
export function soslWords(s: string): string {
  return s
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .replace(/[\\?&|!{}[\]()^~*:"'+-]/g, (c) => `\\${c}`);
}

function fieldsOf(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("fields must be an object of name: value");
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>).slice(0, 100)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(k)) throw new Error(`Not a Salesforce field name: ${k}`);
    if (val !== null && typeof val === "object") throw new Error(`${k}: give a plain value`);
    out[k] = typeof val === "string" ? val.slice(0, 100_000) : val;
  }
  if (!Object.keys(out).length) throw new Error("Give at least one field");
  return out;
}

/** Drops Salesforce's "attributes" block and empty values from a record. */
function clean(r: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    if (k === "attributes" || v === null || v === undefined || v === "") continue;
    out[k] = typeof v === "string" ? clip(v, 4000) : v;
  }
  return out;
}

class Salesforce implements ConnectorInstance {
  constructor(private readonly d: BuiltinDeps) {}

  private base(): string {
    const u = this.d.tokens?.instanceUrl?.();
    if (!u) throw new Error("Salesforce gave no instance address: sign in again");
    return `${u.replace(/\/+$/, "")}/services/data/${SF_API_VERSION}`;
  }

  private api<T = any>(method: string, path: string, body?: unknown) {
    return apiCall<T>(this.d.tokens!, method, `${this.base()}${path}`, body, { fetchFn: this.d.fetchFn });
  }

  async listTools() {
    return SALESFORCE_TOOLS;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    switch (name) {
      case "search_records": {
        const limit = clampLimit(args.limit, 20);
        const words = typeof args.query === "string" ? args.query.trim().slice(0, 200) : "";
        if (args.object !== undefined && args.object !== "") {
          const o = objectOf(args);
          const want = Array.isArray(args.fields)
            ? args.fields.slice(0, 30).map(fieldName)
            : (SEARCHED[o] ?? ["Id", "Name"]);
          const cols = [...new Set(["Id", ...want])];
          const where = args.where && typeof args.where === "object" && !Array.isArray(args.where) ? args.where : {};
          const conds = Object.entries(where as Record<string, unknown>)
            .slice(0, 10)
            .map(([k, v]) => `${fieldName(k)} = ${soqlValue(v)}`);
          if (words && !conds.length)
            throw new Error("With object, give where (field = value); words search all objects");
          const soql = `SELECT ${cols.join(", ")} FROM ${o}${conds.length ? ` WHERE ${conds.join(" AND ")}` : ""} ORDER BY LastModifiedDate DESC LIMIT ${limit}`;
          const r = await this.api<{ totalSize?: number; records?: Record<string, unknown>[] }>(
            "GET",
            `/query?${new URLSearchParams({ q: soql })}`,
          );
          return json({ total: r.totalSize ?? 0, records: (r.records ?? []).map(clean) });
        }
        const w = soslWords(words);
        if (w.replace(/\\/g, "").length < 2)
          throw new Error("Give at least two letters to look for, or an object and where");
        const returning = Object.entries(SEARCHED)
          .map(([o, f]) => `${o}(${f.join(", ")})`)
          .join(", ");
        const sosl = `FIND {${w}} IN ALL FIELDS RETURNING ${returning} LIMIT ${limit}`;
        const r = await this.api<{ searchRecords?: (Record<string, unknown> & { attributes?: { type?: string } })[] }>(
          "GET",
          `/search?${new URLSearchParams({ q: sosl })}`,
        );
        return json((r.searchRecords ?? []).map((x) => ({ object: x.attributes?.type ?? "", ...clean(x) })));
      }
      case "get_record": {
        const r = await this.api<Record<string, unknown>>("GET", `/sobjects/${objectOf(args)}/${idOf(args)}`);
        return json(clean(r));
      }
      case "describe_object": {
        const r = await this.api<{
          name: string;
          label: string;
          fields?: {
            name: string;
            label: string;
            type: string;
            createable?: boolean;
            updateable?: boolean;
            picklistValues?: { value: string; active?: boolean }[];
          }[];
        }>("GET", `/sobjects/${objectOf(args)}/describe`);
        return json({
          name: r.name,
          label: r.label,
          fields: (r.fields ?? []).slice(0, 300).map((f) => ({
            name: f.name,
            label: f.label,
            type: f.type,
            ...(f.createable || f.updateable ? { settable: true } : {}),
            ...(f.picklistValues?.length
              ? {
                  values: f.picklistValues
                    .filter((p) => p.active !== false)
                    .slice(0, 30)
                    .map((p) => p.value),
                }
              : {}),
          })),
        });
      }
      case "create_record": {
        const o = objectOf(args);
        const r = await this.api<{ id: string; success?: boolean }>("POST", `/sobjects/${o}`, fieldsOf(args.fields));
        return json({ created: `${o}/${r.id}` });
      }
      case "update_record": {
        const o = objectOf(args);
        const id = idOf(args);
        await this.api("PATCH", `/sobjects/${o}/${id}`, fieldsOf(args.fields));
        return json({ updated: `${o}/${id}` });
      }
      case "delete_record": {
        const o = objectOf(args);
        const id = idOf(args);
        await this.api("DELETE", `/sobjects/${o}/${id}`);
        return json({ deleted: `${o}/${id}`, note: "In the Salesforce Recycle Bin for 15 days." });
      }
      case "add_task": {
        const o = objectOf(args);
        const id = idOf(args);
        const subject = requireString(args, "subject").slice(0, 255);
        // A Task's WhoId is a contact or lead; WhatId any other record (account, opportunity, case, custom).
        const who = o === "Contact" || o === "Lead";
        const r = await this.api<{ id: string }>("POST", "/sobjects/Task", {
          Subject: subject,
          ...(typeof args.body === "string" && args.body ? { Description: args.body.slice(0, 32_000) } : {}),
          Status: "Completed",
          ActivityDate: new Date().toISOString().slice(0, 10),
          [who ? "WhoId" : "WhatId"]: id,
        });
        return json({ task: r.id, on: `${o}/${id}` });
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }
}

export const salesforceConnector: BuiltinFactory = (d) => new Salesforce(d);

export const SALESFORCE_KINDS: Record<string, BuiltinKind> = {
  salesforce: {
    kind: "salesforce",
    label: "Salesforce",
    family: "crm",
    auth: "oauth",
    provider: "salesforce",
    saas: true,
    tools: SALESFORCE_TOOLS,
    defaultWriteTools: [],
    factory: salesforceConnector,
    // Salesforce has no read-only API scope: what the bot may change is set by the signed-in user's profile and by
    // the Allow changes switch here.
    scopes: () => ["api", "refresh_token", "offline_access"],
    writeSwitch: true,
    probe: { tool: "describe_object", args: { object: "Account" } },
    setup: {
      where: "Salesforce Setup → App Manager → New Connected App (or New External Client App)",
      steps: [
        "Name it Inferazo, give a contact email, tick Enable OAuth Settings.",
        "Callback URL: the redirect URL shown here. Scopes: the ones below. Tick Require PKCE and Require Secret.",
        "Save, wait about 10 minutes, then Manage Consumer Details: copy the consumer key and secret here.",
        "Login host: login.salesforce.com, test.salesforce.com for a sandbox, or your My Domain.",
      ],
      permissions:
        "Manage user data via APIs (api) and Perform requests at any time (refresh_token, offline_access); sign in as a user whose profile sees only what bots need",
      who: "A Salesforce admin (Customize Application)",
      doc: "salesforce.md",
    },
  },
};
