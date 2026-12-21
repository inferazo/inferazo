import type { ConnectorInstance, ToolDef, ToolResult } from "../types";
import type { BuiltinDeps, BuiltinFactory } from "./common";
import { apiCall } from "./oauth";
import type { BuiltinKind } from "./registry";
import { checkAddresses, clampLimit, json, requireString } from "./tools";

/**
 * Google Contacts of the signed-in account through the People API, with the office's own Google app. Reading needs
 * contacts.readonly; creating, changing and deleting the contacts scope, asked for at sign-in only with "Allow changes"
 * on. The company directory (other people in the Workspace) is not included: it needs directory.readonly and a
 * Workspace admin setting, and the office's own user list is already in Inferazo.
 */
const str = (description: string) => ({ type: "string", description });
const obj = (p: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties: p,
  required,
  additionalProperties: false,
});
const id = str("Contact id from search_contacts or list_contacts (people/c…)");
const fields = {
  givenName: str("First name"),
  familyName: str("Last name"),
  emails: { type: "array", items: { type: "string" }, maxItems: 10, description: "Email addresses" },
  phones: { type: "array", items: { type: "string" }, maxItems: 10, description: "Phone numbers" },
  company: str("Company"),
  jobTitle: str("Job title"),
  notes: str("Notes about the person"),
};

export const GOOGLE_CONTACTS_TOOLS: ToolDef[] = [
  {
    name: "search_contacts",
    access: "read",
    description: "Find contacts by name, email, phone or company.",
    inputSchema: obj({ query: str("Words to look for"), limit: { type: "integer", minimum: 1, maximum: 30 } }, [
      "query",
    ]),
  },
  {
    name: "get_contact",
    access: "read",
    description: "Read one contact.",
    inputSchema: obj({ id }, ["id"]),
  },
  {
    name: "list_contacts",
    access: "read",
    description: "The contacts, most recently changed first; pass page from the last answer for more.",
    inputSchema: obj({ limit: { type: "integer", minimum: 1, maximum: 100 }, page: str("next page token") }),
  },
  {
    name: "create_contact",
    access: "write",
    description: "Add a contact.",
    inputSchema: obj(fields),
  },
  {
    name: "update_contact",
    access: "write",
    description: "Change a contact: the fields given replace the old ones (e.g. emails replaces all emails).",
    inputSchema: obj({ id, ...fields }, ["id"]),
  },
  {
    name: "delete_contact",
    access: "write",
    description: "Delete a contact (Google keeps it in Trash for 30 days).",
    inputSchema: obj({ id }, ["id"]),
  },
];

const PERSON_FIELDS = "names,emailAddresses,phoneNumbers,organizations,biographies,metadata";

export function resourceName(args: Record<string, unknown>): string {
  const raw = requireString(args, "id").trim();
  const rn = raw.startsWith("people/") ? raw : `people/${raw}`;
  if (!/^people\/c?\d{1,30}$/.test(rn)) throw new Error("Not a contact id: use search_contacts");
  return rn;
}

interface Person {
  resourceName: string;
  etag?: string;
  names?: { displayName?: string; givenName?: string; familyName?: string }[];
  emailAddresses?: { value?: string }[];
  phoneNumbers?: { value?: string }[];
  organizations?: { name?: string; title?: string }[];
  biographies?: { value?: string }[];
  metadata?: { sources?: { updateTime?: string }[] };
}

const view = (p: Person) => ({
  id: p.resourceName,
  name: p.names?.[0]?.displayName ?? [p.names?.[0]?.givenName, p.names?.[0]?.familyName].filter(Boolean).join(" "),
  emails: (p.emailAddresses ?? []).map((e) => e.value).filter(Boolean),
  phones: (p.phoneNumbers ?? []).map((e) => e.value).filter(Boolean),
  ...(p.organizations?.[0]?.name ? { company: p.organizations[0].name } : {}),
  ...(p.organizations?.[0]?.title ? { jobTitle: p.organizations[0].title } : {}),
  ...(p.biographies?.[0]?.value ? { notes: p.biographies[0].value.slice(0, 4000) } : {}),
});

/** The Person body for the fields given, and which People API fields those are (updatePersonFields). */
function personBody(args: Record<string, unknown>): { body: Record<string, unknown>; touched: string[] } {
  const s = (k: string, max = 200) => {
    const v = args[k];
    if (v === undefined) return undefined;
    if (typeof v !== "string") throw new Error(`${k} must be text`);
    return v.trim().slice(0, max);
  };
  const list = (k: string) => {
    const v = args[k];
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new Error(`${k} must be a list of text`);
    return (v as string[])
      .map((x) => x.trim())
      .filter(Boolean)
      .slice(0, 10);
  };
  const body: Record<string, unknown> = {};
  const touched: string[] = [];
  const g = s("givenName");
  const f = s("familyName");
  if (g !== undefined || f !== undefined) {
    body.names = [{ ...(g ? { givenName: g } : {}), ...(f ? { familyName: f } : {}) }];
    touched.push("names");
  }
  const emails = list("emails");
  if (emails) {
    body.emailAddresses = checkAddresses(emails).map((value) => ({ value }));
    touched.push("emailAddresses");
  }
  const phones = list("phones");
  if (phones) {
    if (phones.some((p) => !/^[+\d][\d ()./-]{2,30}$/.test(p)))
      throw new Error("A phone number has digits, +, spaces or -");
    body.phoneNumbers = phones.map((value) => ({ value }));
    touched.push("phoneNumbers");
  }
  const company = s("company");
  const title = s("jobTitle");
  if (company !== undefined || title !== undefined) {
    body.organizations = [{ ...(company ? { name: company } : {}), ...(title ? { title } : {}) }];
    touched.push("organizations");
  }
  const notes = s("notes", 10_000);
  if (notes !== undefined) {
    body.biographies = [{ value: notes, contentType: "TEXT_PLAIN" }];
    touched.push("biographies");
  }
  return { body, touched };
}

class GoogleContacts implements ConnectorInstance {
  private readonly base: string;
  private warmed = false;
  constructor(private readonly d: BuiltinDeps) {
    this.base = `${(d.env.GOOGLE_PEOPLE_API_BASE ?? "https://people.googleapis.com").replace(/\/+$/, "")}/v1`;
  }
  private api<T = any>(method: string, p: string, body?: unknown) {
    return apiCall<T>(this.d.tokens!, method, `${this.base}${p}`, body, { fetchFn: this.d.fetchFn });
  }

  async listTools() {
    return GOOGLE_CONTACTS_TOOLS;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    switch (name) {
      case "search_contacts": {
        const query = requireString(args, "query").trim().slice(0, 100);
        // Google asks for one search with an empty query first, so its search cache is filled (People API docs).
        if (!this.warmed) {
          await this.api("GET", `/people:searchContacts?query=&readMask=names`).catch(() => {});
          this.warmed = true;
        }
        const q = new URLSearchParams({
          query,
          readMask: PERSON_FIELDS,
          pageSize: String(clampLimit(args.limit, 10, 30)),
        });
        const r = await this.api<{ results?: { person: Person }[] }>("GET", `/people:searchContacts?${q}`);
        return json((r.results ?? []).map((x) => view(x.person)));
      }
      case "get_contact": {
        const p = await this.api<Person>("GET", `/${resourceName(args)}?personFields=${PERSON_FIELDS}`);
        return json(view(p));
      }
      case "list_contacts": {
        const q = new URLSearchParams({
          personFields: PERSON_FIELDS,
          pageSize: String(clampLimit(args.limit, 50, 100)),
          sortOrder: "LAST_MODIFIED_DESCENDING",
        });
        if (typeof args.page === "string" && args.page) {
          if (!/^[\w.=-]{1,500}$/.test(args.page)) throw new Error("Not a page token");
          q.set("pageToken", args.page);
        }
        const r = await this.api<{ connections?: Person[]; nextPageToken?: string; totalPeople?: number }>(
          "GET",
          `/people/me/connections?${q}`,
        );
        return json({
          total: r.totalPeople,
          contacts: (r.connections ?? []).map(view),
          ...(r.nextPageToken ? { page: r.nextPageToken } : {}),
        });
      }
      case "create_contact": {
        const { body, touched } = personBody(args);
        if (!touched.length) throw new Error("Give at least a name, an email or a phone number");
        const p = await this.api<Person>("POST", `/people:createContact?personFields=${PERSON_FIELDS}`, body);
        return json({ created: view(p) });
      }
      case "update_contact": {
        const rn = resourceName(args);
        const { body, touched } = personBody(args);
        if (!touched.length) throw new Error("Give the fields to change");
        // The People API refuses a change without the contact's current etag.
        const cur = await this.api<Person>("GET", `/${rn}?personFields=metadata`);
        const q = new URLSearchParams({ updatePersonFields: touched.join(","), personFields: PERSON_FIELDS });
        const p = await this.api<Person>("PATCH", `/${rn}:updateContact?${q}`, { ...body, etag: cur.etag });
        return json({ updated: view(p) });
      }
      case "delete_contact": {
        const rn = resourceName(args);
        await this.api("DELETE", `/${rn}:deleteContact`);
        return json({ deleted: rn });
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }
}

export const googleContactsConnector: BuiltinFactory = (d) => new GoogleContacts(d);

const G = "https://www.googleapis.com/auth/";
export function googleContactsScopes(config: Record<string, unknown>): string[] {
  return [config.allowWrite === true ? `${G}contacts` : `${G}contacts.readonly`];
}

export const GOOGLE_CONTACTS_KINDS: Record<string, BuiltinKind> = {
  google_contacts: {
    kind: "google_contacts",
    label: "Google Contacts",
    family: "contacts",
    auth: "oauth",
    provider: "google",
    saas: true,
    tools: GOOGLE_CONTACTS_TOOLS,
    defaultWriteTools: [],
    factory: googleContactsConnector,
    scopes: googleContactsScopes,
    writeSwitch: true,
    probe: { tool: "list_contacts", args: { limit: 1 } },
    setup: {
      where: "console.cloud.google.com → the office's Inferazo project → APIs & Services",
      steps: [
        "Library → enable the People API.",
        "OAuth consent screen (Internal) → Data access → add the scope below.",
        "Connect Google Contacts here and sign in with the account whose contacts bots may use.",
      ],
      permissions: "contacts.readonly (contacts only if bots may add, change or delete contacts)",
      who: "A Google Workspace super admin (the project owner)",
      doc: "google-contacts.md",
    },
  },
};
