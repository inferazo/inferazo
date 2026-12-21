import type { ConnectorInstance, ToolResult } from "../types";
import type { BuiltinDeps, BuiltinFactory } from "./common";
import { apiCall } from "./oauth";
import {
  asList,
  checkAddresses,
  clampLimit,
  clip,
  fileResult,
  json,
  MAIL_TOOLS,
  MAX_DOWNLOAD_BYTES,
  requireString,
} from "./tools";

/** Microsoft 365 mail through Microsoft Graph, own Entra app keys. A shared mailbox is config.mailbox. */
interface GraphAddr {
  emailAddress?: { address?: string; name?: string };
}
interface GraphMessage {
  id: string;
  subject?: string;
  from?: GraphAddr;
  toRecipients?: GraphAddr[];
  ccRecipients?: GraphAddr[];
  receivedDateTime?: string;
  isRead?: boolean;
  bodyPreview?: string;
  body?: { contentType?: string; content?: string };
}

export function graphBase(config: Record<string, unknown>): string {
  const mb = typeof config.mailbox === "string" ? config.mailbox.trim() : "";
  return mb ? `/users/${encodeURIComponent(mb)}` : "/me";
}

const addr = (a?: GraphAddr) => a?.emailAddress?.address ?? "";
const addrs = (l?: GraphAddr[]) => (l ?? []).map(addr).filter(Boolean).join(", ");
const recipients = (l: string[]) => l.map((address) => ({ emailAddress: { address } }));
const SELECT = "id,subject,from,receivedDateTime,isRead,bodyPreview";

class OutlookMail implements ConnectorInstance {
  private readonly base: string;
  constructor(private readonly d: BuiltinDeps) {
    this.base = graphBase(d.config);
  }
  private api<T = any>(method: string, p: string, body?: unknown, headers?: Record<string, string>) {
    return apiCall<T>(this.d.tokens!, method, `${this.d.endpoints.msGraph}${this.base}${p}`, body, {
      fetchFn: this.d.fetchFn,
      headers,
    });
  }
  async listTools() {
    return MAIL_TOOLS;
  }
  private summary(m: GraphMessage) {
    return {
      id: m.id,
      from: addr(m.from),
      subject: m.subject ?? "",
      date: m.receivedDateTime ?? "",
      unread: m.isRead === false,
      snippet: m.bodyPreview ?? "",
    };
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    switch (name) {
      case "list_messages": {
        const folder = typeof args.folder === "string" && args.folder ? args.folder : "inbox";
        const q = new URLSearchParams({
          $top: String(clampLimit(args.limit, 20)),
          $select: SELECT,
          $orderby: "receivedDateTime desc",
        });
        if (args.unreadOnly) q.set("$filter", "isRead eq false");
        const r = await this.api<{ value?: GraphMessage[] }>(
          "GET",
          `/mailFolders/${encodeURIComponent(folder)}/messages?${q}`,
        );
        return json((r.value ?? []).map((m) => this.summary(m)));
      }
      case "search_messages": {
        const query = requireString(args, "query").replace(/"/g, "");
        const q = new URLSearchParams({
          $search: `"${query}"`,
          $top: String(clampLimit(args.limit, 20)),
          $select: SELECT,
        });
        const r = await this.api<{ value?: GraphMessage[] }>("GET", `/messages?${q}`);
        return json((r.value ?? []).map((m) => this.summary(m)));
      }
      case "read_message": {
        const id = encodeURIComponent(requireString(args, "id"));
        const m = await this.api<GraphMessage>(
          "GET",
          `/messages/${id}?$select=id,subject,from,toRecipients,ccRecipients,receivedDateTime,body,hasAttachments`,
          undefined,
          { Prefer: 'outlook.body-content-type="text"' },
        );
        const att = await this.api<{ value?: { name: string }[] }>("GET", `/messages/${id}/attachments?$select=name`);
        return json({
          id: m.id,
          from: addr(m.from),
          to: addrs(m.toRecipients),
          cc: addrs(m.ccRecipients),
          subject: m.subject ?? "",
          date: m.receivedDateTime ?? "",
          body: clip(m.body?.content ?? ""),
          attachments: (att.value ?? []).map((a) => a.name),
        });
      }
      case "get_attachment": {
        const id = encodeURIComponent(requireString(args, "id"));
        const want = requireString(args, "name");
        const list = await this.api<{ value?: { id: string; name: string; contentType?: string; size?: number }[] }>(
          "GET",
          `/messages/${id}/attachments?$select=id,name,contentType,size`,
        );
        const a = (list.value ?? []).find((x) => x.name === want);
        if (!a) throw new Error(`No attachment named ${want}`);
        if ((a.size ?? 0) > MAX_DOWNLOAD_BYTES) throw new Error(`${want} is larger than 10 MB`);
        const full = await this.api<{ contentBytes?: string; contentType?: string }>(
          "GET",
          `/messages/${id}/attachments/${encodeURIComponent(a.id)}`,
        );
        if (!full.contentBytes) throw new Error(`${want} is not a file attachment`);
        return fileResult(want, full.contentType ?? a.contentType, Buffer.from(full.contentBytes, "base64"));
      }
      case "list_folders": {
        const r = await this.api<{ value?: { id: string; displayName: string }[] }>("GET", "/mailFolders?$top=100");
        return json((r.value ?? []).map((f) => ({ id: f.id, name: f.displayName })));
      }
      case "draft_reply": {
        const id = encodeURIComponent(requireString(args, "id"));
        const body = requireString(args, "body");
        const d = await this.api<GraphMessage>(
          "POST",
          `/messages/${id}/${args.replyAll ? "createReplyAll" : "createReply"}`,
          {
            comment: body,
          },
        );
        return json({ draftId: d.id, to: addrs(d.toRecipients), subject: d.subject ?? "" });
      }
      case "send_message": {
        const to = checkAddresses(asList(args.to));
        if (!to.length) throw new Error("to is required");
        const cc = checkAddresses(asList(args.cc));
        const subject = requireString(args, "subject");
        const content = requireString(args, "body");
        await this.api("POST", "/sendMail", {
          message: {
            subject,
            body: { contentType: "Text", content },
            toRecipients: recipients(to),
            ccRecipients: recipients(cc),
          },
          saveToSentItems: true,
        });
        return json({ sent: true, to });
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }
}

export const outlookMailConnector: BuiltinFactory = (d) => new OutlookMail(d);
