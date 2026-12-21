import type { ConnectorInstance, ToolDef, ToolResult } from "../types";
import type { BuiltinDeps, BuiltinFactory } from "./common";
import { needString } from "./fields";
import { httpCall } from "./oauth";
import type { BuiltinKind } from "./registry";
import { clampLimit, clip, json, MAX_TEXT, requireString } from "./tools";

/**
 * Notion through its own REST API (api.notion.com/v1, Notion-Version 2022-06-28), with an internal integration's
 * secret. The integration sees only the pages and databases someone shared with it (••• → Connections), so the
 * office decides exactly what bots can reach. Pages are read as plain text; writes add plain paragraphs.
 */
const NOTION_VERSION = "2022-06-28";

const str = (description: string) => ({ type: "string", description });
const limit = { type: "integer", minimum: 1, maximum: 50, description: "How many (default 20)" };
const obj = (p: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties: p,
  required,
  additionalProperties: false,
});
const page = str("Page id or its Notion link");
const properties = {
  type: "object",
  description: 'Notion property values as the API takes them, e.g. {"Status": {"select": {"name": "Done"}}}',
};

export const NOTION_TOOLS: ToolDef[] = [
  {
    name: "search",
    access: "read",
    description: "Find pages and databases shared with the integration, by words in the title.",
    inputSchema: obj({
      query: str("Words in the title; empty lists the most recently edited"),
      kind: { type: "string", enum: ["page", "database"], description: "Only pages or only databases" },
      limit,
    }),
  },
  {
    name: "read_page",
    access: "read",
    description: "Read a page as plain text: its title, properties and blocks (child pages are named, not opened).",
    inputSchema: obj({ page }, ["page"]),
  },
  {
    name: "query_database",
    access: "read",
    description: "List rows of a database, optionally with a Notion filter and sorts.",
    inputSchema: obj(
      {
        database: str("Database id or its Notion link"),
        filter: { type: "object", description: "A Notion database filter object" },
        sorts: { type: "array", items: { type: "object" }, maxItems: 5, description: "Notion sort objects" },
        limit,
      },
      ["database"],
    ),
  },
  {
    name: "create_page",
    access: "write",
    description: "Create a page under a page, or a row in a database, with a title and plain-text paragraphs.",
    inputSchema: obj(
      {
        parent: str("Parent page or database id (or link)"),
        parentType: { type: "string", enum: ["page", "database"], description: "What the parent is (default page)" },
        title: str("Title"),
        text: str("Body text; blank lines start new paragraphs"),
        properties,
      },
      ["parent", "title"],
    ),
  },
  {
    name: "append_page_text",
    access: "write",
    description: "Add plain-text paragraphs to the end of a page.",
    inputSchema: obj({ page, text: str("Text; blank lines start new paragraphs") }, ["page", "text"]),
  },
  {
    name: "update_page",
    access: "write",
    description: "Change a page's title or properties (database rows: status, dates, …).",
    inputSchema: obj({ page, title: str("New title"), properties }, ["page"]),
  },
  {
    name: "archive_page",
    access: "write",
    description: "Move a page to Notion's trash (restorable there for 30 days).",
    inputSchema: obj({ page }, ["page"]),
  },
];

/** A Notion id from an id (with or without dashes) or a notion.so / notion.site link. */
export function notionId(raw: unknown, what = "page"): string {
  const s = String(raw ?? "").trim();
  if (s.length > 500) throw new Error(`Not a Notion ${what} id`);
  const path = /^https?:\/\//.test(s) ? new URL(s).pathname : s;
  const m = /([0-9a-f]{32})(?![0-9a-f])/i.exec(path.replace(/-/g, ""));
  if (!m?.[1]) throw new Error(`Not a Notion ${what} id`);
  const h = m[1].toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

interface RichText {
  plain_text?: string;
}
const plain = (rt: RichText[] | undefined) => (rt ?? []).map((t) => t.plain_text ?? "").join("");

interface Block {
  id: string;
  type: string;
  has_children?: boolean;
  [k: string]: any;
}

/** One block as a line of text; null for blocks with no text (dividers are kept as ---). */
export function blockText(b: Block): string | null {
  const v = b[b.type] ?? {};
  const t = plain(v.rich_text);
  switch (b.type) {
    case "paragraph":
      return t;
    case "heading_1":
      return `# ${t}`;
    case "heading_2":
      return `## ${t}`;
    case "heading_3":
      return `### ${t}`;
    case "bulleted_list_item":
    case "toggle":
      return `- ${t}`;
    case "numbered_list_item":
      return `1. ${t}`;
    case "to_do":
      return `[${v.checked ? "x" : " "}] ${t}`;
    case "quote":
      return `> ${t}`;
    case "callout":
      return `! ${t}`;
    case "code":
      return `\`\`\`\n${t}\n\`\`\``;
    case "divider":
      return "---";
    case "child_page":
      return `[page: ${v.title ?? ""}] (${b.id})`;
    case "child_database":
      return `[database: ${v.title ?? ""}] (${b.id})`;
    case "bookmark":
    case "embed":
    case "link_preview":
      return v.url ?? null;
    case "image":
    case "file":
    case "pdf":
    case "video":
      return `[${b.type}${v.caption?.length ? `: ${plain(v.caption)}` : ""}]`;
    default:
      return t || null;
  }
}

/** A property's value as text (title, select, dates, people…). */
function propText(p: any): string {
  if (!p || typeof p !== "object") return "";
  switch (p.type) {
    case "title":
    case "rich_text":
      return plain(p[p.type]);
    case "number":
      return p.number === null ? "" : String(p.number);
    case "select":
    case "status":
      return p[p.type]?.name ?? "";
    case "multi_select":
      return (p.multi_select ?? []).map((x: any) => x.name).join(", ");
    case "date":
      return p.date ? `${p.date.start ?? ""}${p.date.end ? ` – ${p.date.end}` : ""}` : "";
    case "checkbox":
      return p.checkbox ? "yes" : "no";
    case "people":
      return (p.people ?? []).map((x: any) => x.name ?? x.id).join(", ");
    case "email":
    case "url":
    case "phone_number":
      return p[p.type] ?? "";
    case "relation":
      return (p.relation ?? []).map((x: any) => x.id).join(", ");
    case "formula":
      return String(p.formula?.[p.formula?.type] ?? "");
    default:
      return "";
  }
}

function props(page: any): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(page?.properties ?? {})) {
    const t = propText(v);
    if (t) out[k] = t;
  }
  return out;
}

const titleOf = (x: any): string => {
  if (x?.object === "database") return plain(x.title);
  for (const v of Object.values<any>(x?.properties ?? {})) if (v?.type === "title") return plain(v.title);
  return "";
};

/** Plain text as paragraph blocks, at most 100 (Notion's limit per call), each under 2,000 characters. */
function paragraphs(text: string) {
  const out: unknown[] = [];
  for (const p of text.replace(/\r\n/g, "\n").split(/\n{2,}/)) {
    const s = p.trim();
    for (let i = 0; i < s.length; i += 2000)
      out.push({
        object: "block",
        type: "paragraph",
        paragraph: { rich_text: [{ type: "text", text: { content: s.slice(i, i + 2000) } }] },
      });
  }
  if (out.length > 100) throw new Error("Too much text at once (more than 100 paragraphs)");
  return out;
}

function plainObject(v: unknown, what: string): Record<string, unknown> | undefined {
  if (v === undefined) return undefined;
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${what} must be an object`);
  if (JSON.stringify(v).length > 20_000) throw new Error(`${what} is too large`);
  return v as Record<string, unknown>;
}

/** Most block pages read per read_page call (100 blocks each). */
const MAX_BLOCK_PAGES = 10;

class Notion implements ConnectorInstance {
  constructor(private readonly d: BuiltinDeps) {}

  private api<T = any>(method: string, path: string, body?: unknown) {
    const base = (this.d.env.NOTION_API_BASE ?? "https://api.notion.com/v1").replace(/\/+$/, "");
    return httpCall<T>(method, `${base}${path}`, body, {
      fetchFn: this.d.fetchFn,
      authorization: `Bearer ${needString(this.d.secrets, "token", "The Notion integration secret")}`,
      headers: { "Notion-Version": NOTION_VERSION },
    });
  }

  /** The name of a database's (or a page's) title property, e.g. "Name". */
  private async titleProp(id: string, kind: "page" | "database"): Promise<string> {
    const x = await this.api<any>("GET", `/${kind === "database" ? "databases" : "pages"}/${id}`);
    for (const [k, v] of Object.entries<any>(x.properties ?? {})) if (v?.type === "title") return k;
    return "title";
  }

  async listTools() {
    return NOTION_TOOLS;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    switch (name) {
      case "search": {
        const q = typeof args.query === "string" ? args.query.trim().slice(0, 200) : "";
        const kind = args.kind === "page" || args.kind === "database" ? args.kind : undefined;
        const r = await this.api<{ results?: any[] }>("POST", "/search", {
          ...(q ? { query: q } : {}),
          ...(kind ? { filter: { property: "object", value: kind } } : {}),
          sort: { direction: "descending", timestamp: "last_edited_time" },
          page_size: clampLimit(args.limit, 20),
        });
        return json(
          (r.results ?? []).map((x) => ({
            id: x.id,
            kind: x.object,
            title: titleOf(x),
            edited: x.last_edited_time ?? "",
            link: x.url ?? "",
          })),
        );
      }
      case "read_page": {
        const id = notionId(args.page);
        const p = await this.api<any>("GET", `/pages/${id}`);
        const lines: string[] = [];
        let cursor: string | undefined;
        let size = 0;
        let more = false;
        for (let i = 0; i < MAX_BLOCK_PAGES; i++) {
          const q = new URLSearchParams({ page_size: "100", ...(cursor ? { start_cursor: cursor } : {}) });
          const r = await this.api<{ results?: Block[]; has_more?: boolean; next_cursor?: string | null }>(
            "GET",
            `/blocks/${id}/children?${q}`,
          );
          for (const b of r.results ?? []) {
            const t = blockText(b);
            if (t === null) continue;
            lines.push(t);
            size += t.length + 1;
          }
          more = Boolean(r.has_more && r.next_cursor);
          if (!more || size > MAX_TEXT) break;
          cursor = r.next_cursor ?? undefined;
        }
        return json({
          id: p.id,
          title: titleOf(p),
          link: p.url ?? "",
          properties: props(p),
          text: clip(lines.join("\n")),
          ...(more ? { note: "The page is longer; only the first part is shown." } : {}),
        });
      }
      case "query_database": {
        const id = notionId(args.database, "database");
        const filter = plainObject(args.filter, "filter");
        let sorts: unknown[] | undefined;
        if (args.sorts !== undefined) {
          if (
            !Array.isArray(args.sorts) ||
            args.sorts.length > 5 ||
            args.sorts.some((s) => !s || typeof s !== "object")
          )
            throw new Error("sorts must be a list of up to 5 sort objects");
          sorts = args.sorts;
        }
        const r = await this.api<{ results?: any[]; has_more?: boolean }>("POST", `/databases/${id}/query`, {
          ...(filter ? { filter } : {}),
          ...(sorts ? { sorts } : {}),
          page_size: clampLimit(args.limit, 20),
        });
        return json({
          rows: (r.results ?? []).map((x) => ({
            id: x.id,
            title: titleOf(x),
            link: x.url ?? "",
            properties: props(x),
          })),
          more: r.has_more === true,
        });
      }
      case "create_page": {
        const parentType = args.parentType === "database" ? "database" : "page";
        const parent = notionId(args.parent, parentType);
        const title = requireString(args, "title").trim().slice(0, 2000);
        const extra = plainObject(args.properties, "properties") ?? {};
        if (parentType === "page" && Object.keys(extra).length)
          throw new Error("properties are for rows of a database: use parentType database");
        const key = parentType === "database" ? await this.titleProp(parent, "database") : "title";
        const children = typeof args.text === "string" && args.text.trim() ? paragraphs(args.text) : [];
        const r = await this.api<any>("POST", "/pages", {
          parent: parentType === "database" ? { database_id: parent } : { page_id: parent },
          properties: { ...extra, [key]: { title: [{ type: "text", text: { content: title } }] } },
          ...(children.length ? { children } : {}),
        });
        return json({ created: r.id, link: r.url ?? "" });
      }
      case "append_page_text": {
        const id = notionId(args.page);
        const children = paragraphs(requireString(args, "text"));
        if (!children.length) throw new Error("text is empty");
        await this.api("PATCH", `/blocks/${id}/children`, { children });
        return json({ appended: children.length, to: id });
      }
      case "update_page": {
        const id = notionId(args.page);
        const p: Record<string, unknown> = { ...(plainObject(args.properties, "properties") ?? {}) };
        if (typeof args.title === "string" && args.title.trim())
          p[await this.titleProp(id, "page")] = {
            title: [{ type: "text", text: { content: args.title.trim().slice(0, 2000) } }],
          };
        if (!Object.keys(p).length) throw new Error("Give a title or properties to change");
        const r = await this.api<any>("PATCH", `/pages/${id}`, { properties: p });
        return json({ updated: r.id ?? id, changed: Object.keys(p) });
      }
      case "archive_page": {
        const id = notionId(args.page);
        await this.api("PATCH", `/pages/${id}`, { archived: true });
        return json({ archived: id, note: "In Notion's trash; restorable there for 30 days." });
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }
}

export const notionConnector: BuiltinFactory = (d) => new Notion(d);

export const NOTION_KINDS: Record<string, BuiltinKind> = {
  notion: {
    kind: "notion",
    label: "Notion",
    family: "notes",
    auth: "token",
    saas: true,
    tools: NOTION_TOOLS,
    defaultWriteTools: [],
    factory: notionConnector,
    fields: [
      {
        key: "token",
        label: "Internal integration secret",
        secret: true,
        required: true,
        placeholder: "ntn_…",
        help: "Notion → Settings → Connections → Develop or manage integrations → your integration → Internal Integration Secret",
      },
    ],
    writeSwitch: true,
    probe: { tool: "search", args: { limit: 1 } },
    setup: {
      where: "Notion → Settings → Connections → Develop or manage integrations (notion.so/profile/integrations)",
      steps: [
        "New integration: name it Inferazo, pick the workspace, type Internal, Save.",
        "Under Capabilities tick Read content (and Update content / Insert content only if bots may write); no user information is needed.",
        "Copy the Internal Integration Secret.",
        "In Notion, open each page or database bots may use: ••• → Connections → add Inferazo (its sub-pages come with it).",
        "Here: paste the secret.",
      ],
      permissions:
        "Read content; Update and Insert content only if bots may write; No user information. It reaches only the pages shared with it",
      who: "A Notion workspace owner makes the integration; page owners share pages with it",
      doc: "notion.md",
    },
  },
};
