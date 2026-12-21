import type { ConnectorInstance, ToolDef, ToolResult } from "../types";
import type { BuiltinDeps, BuiltinFactory } from "./common";
import {
  component,
  contentLines,
  DavClient,
  escapeText,
  hasType,
  newName,
  propText,
  serialise,
  unescapeText,
  xmlEscape,
} from "./dav";
import { checkAddresses, clampLimit, clip, json, requireString } from "./tools";

/**
 * Contacts in any standards CardDAV address book (RFC 6352): Nextcloud, Fastmail, iCloud, Radicale, Baïkal… with a
 * user name and an app password. Searches with an addressbook-query REPORT (name, email, organisation or phone
 * contains the words), reads one card, and with "Allow changes" on creates, changes and deletes contacts. New cards
 * are vCard 3.0, which every server takes; changes keep the card's own version and any fields we don't know.
 */
const str = (description: string) => ({ type: "string", description });
const list = (description: string) => ({ type: "array", items: { type: "string" }, maxItems: 10, description });
const obj = (p: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties: p,
  required,
  additionalProperties: false,
});
const fieldProps = {
  name: str("Full name as shown"),
  firstName: str("Given name"),
  lastName: str("Family name"),
  emails: list("Email addresses"),
  phones: list("Phone numbers"),
  organization: str("Company or organisation"),
  title: str("Job title"),
  note: str("A note"),
};

export const CARDDAV_TOOLS: ToolDef[] = [
  {
    name: "search_contacts",
    access: "read",
    description: "Find contacts whose name, email, organisation or phone contains the words. Empty lists some.",
    inputSchema: obj({ query: str("Words to look for"), limit: { type: "integer", minimum: 1, maximum: 50 } }),
  },
  {
    name: "get_contact",
    access: "read",
    description: "Read one contact with all its addresses, phones and note.",
    inputSchema: obj({ id: str("Contact id from search_contacts") }, ["id"]),
  },
  {
    name: "create_contact",
    access: "write",
    description: "Add a contact to the address book.",
    inputSchema: obj(fieldProps, ["name"]),
  },
  {
    name: "update_contact",
    access: "write",
    description: "Change a contact; only the fields given change (a list replaces the whole list).",
    inputSchema: obj({ id: str("Contact id"), ...fieldProps }, ["id"]),
  },
  {
    name: "delete_contact",
    access: "write",
    description: "Delete a contact from the address book.",
    inputSchema: obj({ id: str("Contact id") }, ["id"]),
  },
];

export interface ContactView {
  id: string;
  name: string;
  emails: string[];
  phones: string[];
  organization: string;
  title: string;
  note?: string;
  addresses?: string[];
}

export function contactView(id: string, vcf: string, full = false): ContactView | null {
  const card = component(contentLines(vcf), "VCARD");
  if (!card) return null;
  const all = (n: string) => card.filter((l) => l.name === n).map((l) => unescapeText(l.value).trim());
  const one = (n: string) => all(n)[0] ?? "";
  const n = one("N").split(";");
  const name = one("FN") || [n[1], n[0]].filter(Boolean).join(" ");
  const v: ContactView = {
    id,
    name,
    emails: all("EMAIL").filter(Boolean),
    phones: all("TEL")
      .map((t) => t.replace(/^tel:/i, ""))
      .filter(Boolean),
    organization: one("ORG").replace(/;+$/, "").replace(/;/g, ", "),
    title: one("TITLE"),
  };
  if (full) {
    v.note = clip(one("NOTE"), 4000);
    v.addresses = all("ADR")
      .map((a) =>
        a
          .split(";")
          .map((x) => x.trim())
          .filter(Boolean)
          .join(", "),
      )
      .filter(Boolean);
  }
  return v;
}

const vText = (s: string) => escapeText(s.trim());
const STR = (a: Record<string, unknown>, k: string) => (typeof a[k] === "string" ? (a[k] as string).trim() : undefined);
function strList(a: Record<string, unknown>, k: string): string[] | undefined {
  const v = a[k];
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) throw new Error(`${k} must be a list`);
  return v
    .map((x) => String(x).trim())
    .filter(Boolean)
    .slice(0, 10);
}

/** The lines a change sets, by property name (the existing lines of those names are replaced). */
function fieldLines(a: Record<string, unknown>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const name = STR(a, "name");
  const first = STR(a, "firstName");
  const last = STR(a, "lastName");
  if (name !== undefined) {
    if (!name) throw new Error("name must not be empty");
    out.FN = [`FN:${vText(name)}`];
  }
  if (first !== undefined || last !== undefined || name !== undefined) {
    const [g = "", f = ""] = name && first === undefined && last === undefined ? splitName(name) : [first, last];
    out.N = [`N:${vText(f ?? "")};${vText(g ?? "")};;;`];
  }
  const emails = strList(a, "emails");
  if (emails) out.EMAIL = checkAddresses(emails).map((e) => `EMAIL;TYPE=INTERNET:${vText(e)}`);
  const phones = strList(a, "phones");
  if (phones) {
    for (const p of phones) if (!/^[+\d][\d\s().-]{2,30}$/.test(p)) throw new Error(`Not a phone number: ${p}`);
    out.TEL = phones.map((p) => `TEL;TYPE=VOICE:${vText(p)}`);
  }
  const org = STR(a, "organization");
  if (org !== undefined) out.ORG = org ? [`ORG:${vText(org)}`] : [];
  const title = STR(a, "title");
  if (title !== undefined) out.TITLE = title ? [`TITLE:${vText(title)}`] : [];
  const note = STR(a, "note");
  if (note !== undefined) out.NOTE = note ? [`NOTE:${vText(note.slice(0, 10_000))}`] : [];
  return out;
}

function splitName(full: string): [string, string] {
  const parts = full.trim().split(/\s+/);
  return parts.length > 1 ? [parts.slice(0, -1).join(" "), parts.at(-1)!] : [full.trim(), ""];
}

class CardDav implements ConnectorInstance {
  private readonly dav: DavClient;
  private book: URL | null = null;

  constructor(d: BuiltinDeps) {
    this.dav = new DavClient(d);
  }

  private async addressbook(): Promise<URL> {
    this.book ??= await this.dav.discover("addressbook", "card:addressbook-home-set");
    return this.book;
  }

  private async item(id: string): Promise<URL> {
    const book = await this.addressbook();
    const u = this.dav.resolve(id);
    if (!u.pathname.startsWith(book.pathname) || u.pathname === book.pathname || u.pathname.includes("/../"))
      throw new Error("That contact id is not in this address book");
    return u;
  }

  async listTools() {
    return CARDDAV_TOOLS;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    switch (name) {
      case "search_contacts": {
        const q = typeof args.query === "string" ? args.query.trim().slice(0, 100) : "";
        const limit = clampLimit(args.limit, 20);
        const match = (p: string) =>
          `<card:prop-filter name="${p}"><card:text-match collation="i;unicode-casemap" match-type="contains">${xmlEscape(q)}</card:text-match></card:prop-filter>`;
        const body = `<?xml version="1.0" encoding="utf-8"?><card:addressbook-query xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:prop><d:getetag/><card:address-data/></d:prop>${
          q ? `<card:filter test="anyof">${["FN", "EMAIL", "ORG", "TEL"].map(match).join("")}</card:filter>` : ""
        }<card:limit><card:nresults>${limit}</card:nresults></card:limit></card:addressbook-query>`;
        const words = q.toLowerCase();
        const out: ContactView[] = [];
        for (const r of await this.dav.report(await this.addressbook(), body)) {
          const v = contactView(this.dav.resolve(r.href).pathname, propText(r, "address-data"));
          // Servers that ignore the filter still get the words checked here.
          if (v && (!words || JSON.stringify(v).toLowerCase().includes(words))) out.push(v);
        }
        out.sort((a, b) => a.name.localeCompare(b.name));
        return json(out.slice(0, limit));
      }
      case "get_contact": {
        const u = await this.item(requireString(args, "id"));
        const r = await this.dav.request("GET", u, { headers: { accept: "text/vcard" } });
        const v = contactView(u.pathname, r.text, true);
        if (!v) throw new Error("That item is not a contact");
        return json(v);
      }
      case "create_contact": {
        const set = fieldLines(args);
        if (!set.FN) throw new Error("name is required");
        const file = newName("vcf");
        const lines = [
          "BEGIN:VCARD",
          "VERSION:3.0",
          "PRODID:-//Inferazo//Connector//EN",
          `UID:${file.replace(/\.vcf$/, "")}`,
          ...Object.values(set).flat(),
          "END:VCARD",
        ];
        const u = new URL(file, await this.addressbook());
        await this.dav.request("PUT", u, {
          body: serialise(lines),
          type: "text/vcard; charset=utf-8",
          headers: { "if-none-match": "*" },
        });
        return json({ id: u.pathname, name: STR(args, "name") });
      }
      case "update_contact": {
        const u = await this.item(requireString(args, "id"));
        const set = fieldLines(args);
        if (!Object.keys(set).length) throw new Error("Give at least one field to change");
        const cur = await this.dav.request("GET", u, { headers: { accept: "text/vcard" } });
        const lines = cur.text
          .replace(/\r?\n[ \t]/g, "")
          .split(/\r?\n/)
          .filter((l) => l !== "");
        const endAt = lines.findIndex((l) => /^END:VCARD$/i.test(l));
        if (!lines.some((l) => /^BEGIN:VCARD$/i.test(l)) || endAt < 0) throw new Error("That item is not a contact");
        const kept = lines.slice(0, endAt).filter((l) => {
          const n = l.split(/[;:]/)[0]!;
          return !(n.slice(n.lastIndexOf(".") + 1).toUpperCase() in set);
        });
        const out = [...kept, ...Object.values(set).flat(), ...lines.slice(endAt)];
        await this.dav.request("PUT", u, {
          body: serialise(out),
          type: "text/vcard; charset=utf-8",
          headers: cur.etag ? { "if-match": cur.etag } : {},
        });
        return json({ updated: u.pathname, fields: Object.keys(set) });
      }
      case "delete_contact": {
        const u = await this.item(requireString(args, "id"));
        const head = await this.dav.propfind(u, "0", "<d:getetag/><d:resourcetype/>");
        if (head[0] && hasType(head[0], "collection")) throw new Error("That is an address book, not a contact");
        const etag = head[0] ? propText(head[0], "getetag") : "";
        await this.dav.request("DELETE", u, { headers: etag ? { "if-match": etag } : {} });
        return json({ deleted: u.pathname });
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }
}

export const carddavConnector: BuiltinFactory = (d) => new CardDav(d);
