import type { ConnectorInstance, ToolDef, ToolResult } from "../types";
import type { BuiltinDeps, BuiltinFactory } from "./common";
import { apiCall } from "./oauth";
import { clampLimit, clip, json, requireString } from "./tools";

/**
 * HubSpot CRM (contacts, companies, deals and their notes) through HubSpot's own REST API, v3/v4. Signs in with the
 * office's own HubSpot app (OAuth) or a private app's access token pasted in the wizard. Our own code: no HubSpot MCP
 * server passed vetting (DECISIONS "Catalog exclusions").
 *
 * Writes (create_record, update_record, add_note, delete_record) are offered only with "Allow changes" on, and a bot's
 * approval rules decide each one (delete_record always waits for a person unless a rule says otherwise).
 */
export const HUBSPOT_OBJECTS = ["contacts", "companies", "deals"] as const;
type HsObject = (typeof HUBSPOT_OBJECTS)[number];

/** The properties read and shown for each object (HubSpot returns only these). */
const PROPS: Record<HsObject, string[]> = {
  contacts: ["firstname", "lastname", "email", "phone", "company", "jobtitle", "lifecyclestage", "hs_lastmodifieddate"],
  companies: ["name", "domain", "industry", "city", "country", "phone", "numberofemployees", "hs_lastmodifieddate"],
  deals: ["dealname", "amount", "dealstage", "pipeline", "closedate", "hubspot_owner_id", "hs_lastmodifieddate"],
};

/** HubSpot-defined association type ids from a note to each object (crm v4 associations). */
const NOTE_TO: Record<HsObject, number> = { contacts: 202, companies: 190, deals: 214 };

const str = (description: string) => ({ type: "string", description });
const object = {
  type: "string",
  enum: [...HUBSPOT_OBJECTS],
  description: "contacts, companies or deals",
};
const properties = {
  type: "object",
  description:
    'Field names and values, e.g. {"email": "a@b.example", "firstname": "Ana"} for a contact, {"dealname": …, "amount": "1200"} for a deal',
  additionalProperties: { type: ["string", "number", "boolean"] },
};
const obj = (p: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties: p,
  required,
  additionalProperties: false,
});

export const HUBSPOT_TOOLS: ToolDef[] = [
  {
    name: "search_records",
    access: "read",
    description: "Find contacts, companies or deals by words (name, email, domain…). Newest first.",
    inputSchema: obj(
      {
        object,
        query: str("Words to look for; empty lists the newest"),
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
      ["object"],
    ),
  },
  {
    name: "get_record",
    access: "read",
    description: "Read one contact, company or deal with the ids of the records it is linked to.",
    inputSchema: obj({ object, id: str("Record id from search_records") }, ["object", "id"]),
  },
  {
    name: "list_notes",
    access: "read",
    description: "The notes on a contact, company or deal, newest first.",
    inputSchema: obj({ object, id: str("Record id"), limit: { type: "integer", minimum: 1, maximum: 50 } }, [
      "object",
      "id",
    ]),
  },
  {
    name: "create_record",
    access: "write",
    description: "Create a contact, company or deal with the given fields.",
    inputSchema: obj({ object, properties }, ["object", "properties"]),
  },
  {
    name: "update_record",
    access: "write",
    description: "Change fields of a contact, company or deal.",
    inputSchema: obj({ object, id: str("Record id"), properties }, ["object", "id", "properties"]),
  },
  {
    name: "add_note",
    access: "write",
    description: "Add a note to a contact, company or deal.",
    inputSchema: obj({ object, id: str("Record id"), body: str("The note, plain text") }, ["object", "id", "body"]),
  },
  {
    name: "delete_record",
    access: "write",
    description: "Delete (archive) a contact, company or deal. HubSpot keeps it restorable for 90 days.",
    inputSchema: obj({ object, id: str("Record id") }, ["object", "id"]),
  },
];

function objectOf(args: Record<string, unknown>): HsObject {
  const o = String(args.object ?? "");
  if (!(HUBSPOT_OBJECTS as readonly string[]).includes(o))
    throw new Error("object must be contacts, companies or deals");
  return o as HsObject;
}

function idOf(args: Record<string, unknown>): string {
  const id = requireString(args, "id").trim();
  if (!/^\d{1,20}$/.test(id)) throw new Error("A HubSpot id is a number");
  return id;
}

function propsOf(args: Record<string, unknown>): Record<string, string> {
  const p = args.properties;
  if (!p || typeof p !== "object" || Array.isArray(p)) throw new Error("properties must be an object of field: value");
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(p as Record<string, unknown>).slice(0, 50)) {
    if (!/^[a-z0-9_]{1,100}$/.test(k)) throw new Error(`Not a HubSpot field name: ${k}`);
    if (v === null || typeof v === "object") throw new Error(`${k}: give a plain value`);
    out[k] = String(v).slice(0, 10_000);
  }
  if (!Object.keys(out).length) throw new Error("Give at least one field");
  return out;
}

interface HsRecord {
  id: string;
  properties?: Record<string, string | null>;
  associations?: Record<string, { results?: { id: string }[] }>;
  createdAt?: string;
  updatedAt?: string;
  archived?: boolean;
}

const view = (o: HsObject, r: HsRecord) => {
  const props: Record<string, string> = {};
  for (const k of PROPS[o]) {
    const v = r.properties?.[k];
    if (v !== null && v !== undefined && v !== "") props[k] = v;
  }
  return { id: r.id, ...props };
};

class HubSpot implements ConnectorInstance {
  constructor(private readonly d: BuiltinDeps) {}

  private api<T = any>(method: string, path: string, body?: unknown) {
    return apiCall<T>(this.d.tokens!, method, `${this.d.endpoints.hubspotApi}${path}`, body, {
      fetchFn: this.d.fetchFn,
    });
  }

  async listTools() {
    return HUBSPOT_TOOLS;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    switch (name) {
      case "search_records": {
        const o = objectOf(args);
        const q = typeof args.query === "string" ? args.query.trim().slice(0, 200) : "";
        const r = await this.api<{ results?: HsRecord[]; total?: number }>("POST", `/crm/v3/objects/${o}/search`, {
          ...(q ? { query: q } : {}),
          limit: clampLimit(args.limit, 20),
          properties: PROPS[o],
          sorts: [{ propertyName: "hs_lastmodifieddate", direction: "DESCENDING" }],
        });
        return json({ total: r.total ?? r.results?.length ?? 0, results: (r.results ?? []).map((x) => view(o, x)) });
      }
      case "get_record": {
        const o = objectOf(args);
        const others = HUBSPOT_OBJECTS.filter((x) => x !== o);
        const q = new URLSearchParams({ properties: PROPS[o].join(","), associations: others.join(",") });
        const r = await this.api<HsRecord>("GET", `/crm/v3/objects/${o}/${idOf(args)}?${q}`);
        const linked: Record<string, string[]> = {};
        for (const [k, v] of Object.entries(r.associations ?? {}))
          linked[k] = [...new Set((v.results ?? []).map((x) => x.id))].slice(0, 50);
        return json({ ...view(o, r), created: r.createdAt, updated: r.updatedAt, linked });
      }
      case "list_notes": {
        const o = objectOf(args);
        const a = await this.api<{ results?: { toObjectId: string | number }[] }>(
          "GET",
          `/crm/v4/objects/${o}/${idOf(args)}/associations/notes?limit=100`,
        );
        const ids = (a.results ?? []).map((x) => String(x.toObjectId));
        if (!ids.length) return json([]);
        const r = await this.api<{ results?: HsRecord[] }>("POST", "/crm/v3/objects/notes/batch/read", {
          inputs: ids.slice(0, 100).map((id) => ({ id })),
          properties: ["hs_note_body", "hs_timestamp"],
        });
        const notes = (r.results ?? [])
          .map((n) => ({
            id: n.id,
            at: n.properties?.hs_timestamp ?? n.createdAt ?? "",
            // Notes are HTML in HubSpot; the bot reads them as text.
            text: clip(
              String(n.properties?.hs_note_body ?? "")
                .replace(/<br\s*\/?>/gi, "\n")
                .replace(/<[^>]+>/g, "")
                .trim(),
              4000,
            ),
          }))
          .sort((x, y) => (x.at < y.at ? 1 : -1))
          .slice(0, clampLimit(args.limit, 20));
        return json(notes);
      }
      case "create_record": {
        const o = objectOf(args);
        const r = await this.api<HsRecord>("POST", `/crm/v3/objects/${o}`, { properties: propsOf(args) });
        return json({ created: view(o, r) });
      }
      case "update_record": {
        const o = objectOf(args);
        const r = await this.api<HsRecord>("PATCH", `/crm/v3/objects/${o}/${idOf(args)}`, {
          properties: propsOf(args),
        });
        return json({ updated: view(o, r) });
      }
      case "add_note": {
        const o = objectOf(args);
        const id = idOf(args);
        const body = requireString(args, "body").slice(0, 60_000);
        const esc = body.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n/g, "<br>");
        const r = await this.api<HsRecord>("POST", "/crm/v3/objects/notes", {
          properties: { hs_note_body: esc, hs_timestamp: new Date().toISOString() },
          associations: [
            {
              to: { id },
              types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: NOTE_TO[o] }],
            },
          ],
        });
        return json({ note: r.id, on: `${o}/${id}` });
      }
      case "delete_record": {
        const o = objectOf(args);
        const id = idOf(args);
        await this.api("DELETE", `/crm/v3/objects/${o}/${id}`);
        return json({ deleted: `${o}/${id}`, note: "Archived in HubSpot; restorable there for 90 days." });
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }
}

export const hubspotConnector: BuiltinFactory = (d) => new HubSpot(d);

/** OAuth scopes: read always; write only when the admin allowed changes on this connector. */
export function hubspotScopes(config: Record<string, unknown>): string[] {
  const s = ["oauth"];
  for (const o of HUBSPOT_OBJECTS) {
    s.push(`crm.objects.${o}.read`);
    if (config.allowWrite === true) s.push(`crm.objects.${o}.write`);
  }
  return s;
}
