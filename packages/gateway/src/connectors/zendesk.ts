import type { ConnectorInstance, ToolDef, ToolResult } from "../types";
import type { BuiltinDeps, BuiltinFactory } from "./common";
import { basicAuth, needString } from "./fields";
import { httpCall } from "./oauth";
import type { BuiltinKind } from "./registry";
import { clampLimit, clip, json, requireString } from "./tools";

/**
 * Zendesk Support tickets through the Zendesk REST API (v2), as one agent, with an API token the admin makes
 * (Basic "email/token:TOKEN"). The subdomain decides the address: https://<subdomain>.zendesk.com.
 *
 * A public reply emails the customer, so it is its own tool, reply_to_ticket (the bots see it as a send and ask a
 * person first unless a rule says otherwise); an internal note is add_internal_note. Writes are offered only with
 * "Allow changes" on. delete_ticket moves a ticket to Zendesk's deleted tickets, restorable there for 30 days.
 */
const SUBDOMAIN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const STATUSES = ["new", "open", "pending", "hold", "solved", "closed"];
const PRIORITIES = ["low", "normal", "high", "urgent"];

const str = (description: string) => ({ type: "string", description });
const obj = (p: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties: p,
  required,
  additionalProperties: false,
});
const id = { type: "integer", minimum: 1, description: "Ticket number" };
const tags = {
  type: "array",
  items: { type: "string" },
  maxItems: 20,
  description: "Tags (replace the ticket's tags)",
};

export const ZENDESK_TOOLS: ToolDef[] = [
  {
    name: "search_tickets",
    access: "read",
    description: "Find tickets by words in them and/or their status, newest first.",
    inputSchema: obj({
      query: str("Words to look for"),
      status: { type: "string", enum: STATUSES },
      limit: { type: "integer", minimum: 1, maximum: 50 },
    }),
  },
  {
    name: "get_ticket",
    access: "read",
    description: "Read one ticket with its conversation (public replies and internal notes marked).",
    inputSchema: obj({ id }, ["id"]),
  },
  {
    name: "create_ticket",
    access: "write",
    description: "Open a new ticket. Zendesk may email the requester that it was received.",
    inputSchema: obj(
      {
        subject: str("Subject"),
        body: str("First message, plain text"),
        requesterEmail: str("Requester's email address (default: the connector's agent)"),
        requesterName: str("Requester's name"),
        priority: { type: "string", enum: PRIORITIES },
        tags,
      },
      ["subject", "body"],
    ),
  },
  {
    name: "update_ticket",
    access: "write",
    description: "Change a ticket's status, priority, assignee or tags. Sends nothing to the customer itself.",
    inputSchema: obj(
      {
        id,
        status: { type: "string", enum: STATUSES.filter((s) => s !== "new" && s !== "closed") },
        priority: { type: "string", enum: PRIORITIES },
        assigneeId: { type: "integer", minimum: 1, description: "Agent user id" },
        tags,
      },
      ["id"],
    ),
  },
  {
    name: "reply_to_ticket",
    access: "write",
    description: "Send a public reply on a ticket: Zendesk emails it to the customer.",
    inputSchema: obj(
      { id, body: str("The reply, plain text"), status: { type: "string", enum: ["open", "pending", "solved"] } },
      ["id", "body"],
    ),
  },
  {
    name: "add_internal_note",
    access: "write",
    description: "Add an internal note to a ticket: only agents see it, the customer gets nothing.",
    inputSchema: obj({ id, body: str("The note, plain text") }, ["id", "body"]),
  },
  {
    name: "delete_ticket",
    access: "write",
    description: "Delete a ticket. Zendesk keeps it in deleted tickets for 30 days, where an admin can restore it.",
    inputSchema: obj({ id }, ["id"]),
  },
];

/** The Zendesk subdomain from what was typed: "yourfirm", "yourfirm.zendesk.com" or "https://yourfirm.zendesk.com". */
export function zendeskSubdomain(raw: unknown): string {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/\.zendesk\.com$/, "");
  if (!SUBDOMAIN.test(s)) throw new Error("The Zendesk subdomain is the first part of yourfirm.zendesk.com");
  return s;
}

function ticketId(v: unknown): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 1e12) throw new Error("A ticket number is a whole number");
  return n;
}

function tagList(v: unknown): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) throw new Error("tags must be a list");
  return v
    .map((t) => String(t).trim().replace(/\s+/g, "_").slice(0, 80))
    .filter(Boolean)
    .slice(0, 20);
}

function oneOf(v: unknown, list: string[], what: string): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (!list.includes(String(v))) throw new Error(`${what} must be one of ${list.join(", ")}`);
  return String(v);
}

interface ZdTicket {
  id: number;
  subject?: string;
  status?: string;
  priority?: string | null;
  requester_id?: number;
  assignee_id?: number | null;
  tags?: string[];
  created_at?: string;
  updated_at?: string;
}

const ticketView = (t: ZdTicket) => ({
  id: t.id,
  subject: t.subject ?? "",
  status: t.status ?? "",
  ...(t.priority ? { priority: t.priority } : {}),
  ...(t.assignee_id ? { assigneeId: t.assignee_id } : {}),
  ...(t.tags?.length ? { tags: t.tags } : {}),
  updated: t.updated_at ?? "",
});

class Zendesk implements ConnectorInstance {
  private readonly root: string;
  constructor(private readonly d: BuiltinDeps) {
    this.root = (d.env.ZENDESK_API_BASE ?? `https://${zendeskSubdomain(d.config.subdomain)}.zendesk.com`).replace(
      /\/+$/,
      "",
    );
  }

  private api<T = any>(method: string, path: string, body?: unknown) {
    const email = needString(this.d.config, "email", "The agent email");
    const token = needString(this.d.secrets, "token", "The API token");
    return httpCall<T>(method, `${this.root}/api/v2${path}`, body, {
      fetchFn: this.d.fetchFn,
      authorization: basicAuth(`${email}/token`, token),
      noRedirects: true,
    });
  }

  async listTools() {
    return ZENDESK_TOOLS;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    switch (name) {
      case "search_tickets": {
        // Zendesk's own search words: a colon or quote in the words could add another filter (type:user), so those
        // characters are dropped; the search stays on tickets.
        const words =
          typeof args.query === "string"
            ? args.query
                .replace(/[:"'\\]/g, " ")
                .trim()
                .slice(0, 200)
            : "";
        const status = oneOf(args.status, STATUSES, "status");
        const query = ["type:ticket", status ? `status:${status}` : "", words].filter(Boolean).join(" ");
        const q = new URLSearchParams({
          query,
          sort_by: "updated_at",
          sort_order: "desc",
          per_page: String(clampLimit(args.limit, 20)),
        });
        const r = await this.api<{ results?: ZdTicket[]; count?: number }>("GET", `/search.json?${q}`);
        return json({ count: r.count ?? r.results?.length ?? 0, tickets: (r.results ?? []).map(ticketView) });
      }
      case "get_ticket": {
        const n = ticketId(args.id);
        const t = await this.api<{ ticket: ZdTicket }>("GET", `/tickets/${n}.json`);
        const c = await this.api<{
          comments?: {
            id: number;
            author_id: number;
            public: boolean;
            plain_body?: string;
            body?: string;
            created_at: string;
          }[];
        }>("GET", `/tickets/${n}/comments.json?sort_order=asc`);
        return json({
          ...ticketView(t.ticket),
          requesterId: t.ticket.requester_id,
          created: t.ticket.created_at,
          conversation: (c.comments ?? []).slice(-50).map((x) => ({
            at: x.created_at,
            authorId: x.author_id,
            kind: x.public ? "public" : "internal note",
            text: clip(x.plain_body ?? x.body ?? "", 4000),
          })),
        });
      }
      case "create_ticket": {
        const subject = requireString(args, "subject").slice(0, 250);
        const body = requireString(args, "body").slice(0, 60_000);
        const email = typeof args.requesterEmail === "string" ? args.requesterEmail.trim() : "";
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
          throw new Error("requesterEmail is not an email address");
        const r = await this.api<{ ticket: ZdTicket }>("POST", "/tickets.json", {
          ticket: {
            subject,
            comment: { body },
            ...(email
              ? {
                  requester: {
                    email,
                    ...(typeof args.requesterName === "string" ? { name: args.requesterName.slice(0, 100) } : {}),
                  },
                }
              : {}),
            ...(oneOf(args.priority, PRIORITIES, "priority") ? { priority: args.priority } : {}),
            ...(tagList(args.tags) ? { tags: tagList(args.tags) } : {}),
          },
        });
        return json({ created: ticketView(r.ticket) });
      }
      case "update_ticket": {
        const n = ticketId(args.id);
        const ticket: Record<string, unknown> = {};
        const status = oneOf(args.status, ["open", "pending", "hold", "solved"], "status");
        if (status) ticket.status = status;
        const pr = oneOf(args.priority, PRIORITIES, "priority");
        if (pr) ticket.priority = pr;
        if (args.assigneeId !== undefined) ticket.assignee_id = ticketId(args.assigneeId);
        const tg = tagList(args.tags);
        if (tg) ticket.tags = tg;
        if (!Object.keys(ticket).length) throw new Error("Say what to change: status, priority, assigneeId or tags");
        const r = await this.api<{ ticket: ZdTicket }>("PUT", `/tickets/${n}.json`, { ticket });
        return json({ updated: ticketView(r.ticket) });
      }
      case "reply_to_ticket":
      case "add_internal_note": {
        const n = ticketId(args.id);
        const body = requireString(args, "body").slice(0, 60_000);
        const pub = name === "reply_to_ticket";
        const status = pub ? oneOf(args.status, ["open", "pending", "solved"], "status") : undefined;
        const r = await this.api<{ ticket: ZdTicket }>("PUT", `/tickets/${n}.json`, {
          ticket: { comment: { body, public: pub }, ...(status ? { status } : {}) },
        });
        return json({
          ticket: n,
          added: pub ? "public reply (emailed to the customer)" : "internal note",
          status: r.ticket?.status,
        });
      }
      case "delete_ticket": {
        const n = ticketId(args.id);
        await this.api("DELETE", `/tickets/${n}.json`);
        return json({ deleted: n, note: "In Zendesk's deleted tickets for 30 days; an admin can restore it there." });
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }
}

export const zendeskConnector: BuiltinFactory = (d) => new Zendesk(d);

export const ZENDESK_KINDS: Record<string, BuiltinKind> = {
  zendesk: {
    kind: "zendesk",
    label: "Zendesk Support",
    family: "support",
    auth: "token",
    saas: true,
    tools: ZENDESK_TOOLS,
    defaultWriteTools: [],
    factory: zendeskConnector,
    fields: [
      {
        key: "subdomain",
        label: "Zendesk subdomain",
        required: true,
        placeholder: "yourfirm (from yourfirm.zendesk.com)",
      },
      {
        key: "email",
        label: "Agent email the bot acts as",
        required: true,
        type: "email",
        placeholder: "support-bot@yourfirm.example",
      },
      {
        key: "token",
        label: "API token",
        secret: true,
        required: true,
        help: "Admin Center → Apps and integrations → APIs → Zendesk API → Token access",
      },
    ],
    checkConfig: async (c) => ({ subdomain: zendeskSubdomain(c.subdomain), email: c.email }),
    writeSwitch: true,
    probe: { tool: "search_tickets", args: { limit: 1 } },
    setup: {
      where: "Zendesk Admin Center → Apps and integrations → APIs → Zendesk API",
      steps: [
        "On the Settings tab switch Token access on.",
        "Add API token, describe it as Inferazo, copy it once.",
        "Enter the subdomain, the email of the agent the bot acts as, and the token here.",
      ],
      permissions:
        "An API token acts with the named agent's own role: pick an agent whose role sees only the groups bots may handle",
      who: "A Zendesk admin",
      doc: "zendesk.md",
    },
  },
};
