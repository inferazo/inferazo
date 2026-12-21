import type { ToolDef, ToolResult } from "../types";

/**
 * One tool set per family, the same names on every provider, so a bot's scope reads the same whether the
 * office uses Microsoft 365, Google Workspace or its own mail server.
 */
const str = (description: string) => ({ type: "string", description });
const int = (description: string) => ({ type: "integer", description, minimum: 1, maximum: 50 });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

export const MAIL_TOOLS: ToolDef[] = [
  {
    name: "list_messages",
    access: "read",
    description: "List the newest messages in a folder (default: the inbox).",
    inputSchema: obj({
      folder: str("Folder or label; default inbox"),
      limit: int("How many, newest first (default 20)"),
      unreadOnly: { type: "boolean", description: "Only unread messages" },
    }),
  },
  {
    name: "search_messages",
    access: "read",
    description: "Search messages by words in the sender, subject or body.",
    inputSchema: obj({ query: str("Words to look for"), limit: int("How many (default 20)") }, ["query"]),
  },
  {
    name: "read_message",
    access: "read",
    description: "Read one message: headers, plain-text body and attachment names.",
    inputSchema: obj({ id: str("Message id from list_messages or search_messages") }, ["id"]),
  },
  { name: "list_folders", access: "read", description: "List folders or labels.", inputSchema: obj({}) },
  {
    name: "get_attachment",
    access: "read",
    description: "Download one attachment of a message (base64, up to 10 MB), by its file name from read_message.",
    inputSchema: obj({ id: str("Message id"), name: str("Attachment file name, as read_message lists it") }, [
      "id",
      "name",
    ]),
  },
  {
    name: "draft_reply",
    access: "write",
    description: "Save a reply to a message as a draft in the mailbox. Nothing is sent; a person sends it.",
    inputSchema: obj(
      {
        id: str("Message id to reply to"),
        body: str("Plain-text reply"),
        replyAll: { type: "boolean", description: "Reply to everyone on the message" },
      },
      ["id", "body"],
    ),
  },
  {
    name: "send_message",
    access: "write",
    cap: "send",
    description: "Send an email now. Off unless an admin allows it; counts against the daily send limit.",
    inputSchema: obj(
      {
        to: { type: "array", items: { type: "string" }, description: "Recipient addresses", minItems: 1, maxItems: 20 },
        subject: str("Subject"),
        body: str("Plain-text body"),
        cc: { type: "array", items: { type: "string" }, maxItems: 20 },
        inReplyToId: str("Message id this replies to, if any"),
      },
      ["to", "subject", "body"],
    ),
  },
];

/** Tools a new mailbox connector allows by default besides the read tools (plan: read + drafts). */
export const MAIL_DRAFT_TOOLS = ["draft_reply"];

export const CALENDAR_TOOLS: ToolDef[] = [
  {
    name: "list_events",
    access: "read",
    description: "List calendar events between two times (default: the next 7 days).",
    inputSchema: obj({ from: str("ISO 8601 start"), to: str("ISO 8601 end"), limit: int("How many (default 20)") }),
  },
  {
    name: "free_busy",
    access: "read",
    description: "Busy periods for this calendar, or for the given addresses in the same organisation.",
    inputSchema: obj(
      {
        from: str("ISO 8601 start"),
        to: str("ISO 8601 end"),
        emails: { type: "array", items: { type: "string" }, maxItems: 20 },
      },
      ["from", "to"],
    ),
  },
  {
    name: "create_event",
    access: "write",
    cap: "create_event",
    description: "Create a calendar event (invitations go to attendees). Off unless an admin allows it.",
    inputSchema: obj(
      {
        subject: str("Title"),
        start: str("ISO 8601 start"),
        end: str("ISO 8601 end"),
        attendees: { type: "array", items: { type: "string" }, maxItems: 50 },
        location: str("Where"),
        body: str("Description"),
      },
      ["subject", "start", "end"],
    ),
  },
];

export const FILES_TOOLS: ToolDef[] = [
  {
    name: "list_files",
    access: "read",
    description: "List files and folders in a folder (default: the top folder).",
    inputSchema: obj({ folder: str("Folder path or id; default the top folder"), limit: int("How many (default 50)") }),
  },
  {
    name: "search_files",
    access: "read",
    description: "Find files by name or by words inside text files.",
    inputSchema: obj({ query: str("Words to look for"), limit: int("How many (default 20)") }, ["query"]),
  },
  {
    name: "read_file",
    access: "read",
    description: "Read a text file (or a Google Doc as text). Other files return their name, type and size.",
    inputSchema: obj({ file: str("File path or id from list_files or search_files") }, ["file"]),
  },
  {
    name: "download_file",
    access: "read",
    description: "Download a file's bytes (base64, up to 10 MB), e.g. a PDF or a scan, for the server to read.",
    inputSchema: obj({ file: str("File path or id from list_files or search_files") }, ["file"]),
  },
];

/** Largest file get_attachment and download_file return (base64 grows it by a third on the wire). */
export const MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024;

/** The result shape of get_attachment and download_file. "data" is base64; the activity log never stores it. */
export function fileResult(name: string, mime: string | undefined, data: Uint8Array): ToolResult {
  if (data.byteLength > MAX_DOWNLOAD_BYTES) throw new Error(`${name} is larger than 10 MB`);
  return json({
    name,
    mimeType: mime || "application/octet-stream",
    size: data.byteLength,
    data: Buffer.from(data).toString("base64"),
  });
}

export function clampLimit(v: unknown, dflt: number, max = 50): number {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? Math.min(n, max) : dflt;
}

export function requireString(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== "string" || !v.trim()) throw new Error(`${key} is required`);
  return v;
}

export function asList(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (typeof v === "string") return v.split(/[,;]\s*/).filter(Boolean);
  if (Array.isArray(v)) return v.map(String).filter(Boolean);
  throw new Error("Expected a list of addresses");
}

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
export function checkAddresses(list: string[]): string[] {
  for (const a of list) if (!EMAIL.test(a)) throw new Error(`Not an email address: ${a}`);
  return list;
}

/** Defaults to the next 7 days; validates ISO times. */
export function timeRange(args: Record<string, unknown>): { from: string; to: string } {
  const from = args.from ? new Date(String(args.from)) : new Date();
  const to = args.to ? new Date(String(args.to)) : new Date(from.getTime() + 7 * 86_400_000);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new Error("from and to must be ISO 8601 times");
  if (to <= from) throw new Error("to must be after from");
  return { from: from.toISOString(), to: to.toISOString() };
}

export const json = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v, null, 1) }] });

export const MAX_TEXT = 20_000;
export function clip(s: string, n = MAX_TEXT): string {
  return s.length > n ? `${s.slice(0, n)}\n…[${s.length - n} more characters]` : s;
}
