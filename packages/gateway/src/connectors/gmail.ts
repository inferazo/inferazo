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

/** Gmail through the Gmail API with the office's own Google app keys (scope gmail.modify). */
interface GmailHeader {
  name: string;
  value: string;
}
interface GmailPart {
  mimeType?: string;
  filename?: string;
  body?: { data?: string; size?: number; attachmentId?: string };
  headers?: GmailHeader[];
  parts?: GmailPart[];
}
interface GmailMessage {
  id: string;
  threadId?: string;
  snippet?: string;
  labelIds?: string[];
  internalDate?: string;
  payload?: GmailPart;
}

const header = (m: GmailMessage, name: string) =>
  m.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";

const b64 = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function walk(p: GmailPart | undefined, out: { text: string[]; html: string[]; files: string[] }) {
  if (!p) return;
  if (p.filename) out.files.push(p.filename);
  else if (p.mimeType === "text/plain" && p.body?.data) out.text.push(b64(p.body.data));
  else if (p.mimeType === "text/html" && p.body?.data) out.html.push(b64(p.body.data));
  for (const c of p.parts ?? []) walk(c, out);
}

/** A plain-text RFC 822 message, base64url-encoded as the Gmail API wants it. */
export function rfc822(h: Record<string, string | undefined>, body: string): string {
  const enc = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString("base64")}?=`);
  const lines = Object.entries(h)
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}: ${k === "Subject" ? enc(v as string) : (v as string).replace(/[\r\n]+/g, " ")}`);
  lines.push("MIME-Version: 1.0", 'Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: 8bit");
  return Buffer.from(`${lines.join("\r\n")}\r\n\r\n${body}`).toString("base64url");
}

class Gmail implements ConnectorInstance {
  constructor(private readonly d: BuiltinDeps) {}
  private url(p: string) {
    return `${this.d.endpoints.googleApi}/gmail/v1/users/me${p}`;
  }
  private api<T = any>(method: string, p: string, body?: unknown) {
    return apiCall<T>(this.d.tokens!, method, this.url(p), body, { fetchFn: this.d.fetchFn });
  }
  async listTools() {
    return MAIL_TOOLS;
  }

  private async summaries(ids: { id: string }[]) {
    const q = new URLSearchParams({ format: "metadata" });
    for (const h of ["From", "Subject", "Date"]) q.append("metadataHeaders", h);
    return Promise.all(
      ids.map(async ({ id }) => {
        const m = await this.api<GmailMessage>("GET", `/messages/${encodeURIComponent(id)}?${q}`);
        return {
          id: m.id,
          from: header(m, "From"),
          subject: header(m, "Subject"),
          date: header(m, "Date"),
          unread: (m.labelIds ?? []).includes("UNREAD"),
          snippet: m.snippet ?? "",
        };
      }),
    );
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    switch (name) {
      case "list_messages": {
        const q = new URLSearchParams({
          maxResults: String(clampLimit(args.limit, 20)),
          labelIds: typeof args.folder === "string" && args.folder ? args.folder : "INBOX",
        });
        if (args.unreadOnly) q.set("q", "is:unread");
        const r = await this.api<{ messages?: { id: string }[] }>("GET", `/messages?${q}`);
        return json(await this.summaries(r.messages ?? []));
      }
      case "search_messages": {
        const q = new URLSearchParams({
          maxResults: String(clampLimit(args.limit, 20)),
          q: requireString(args, "query"),
        });
        const r = await this.api<{ messages?: { id: string }[] }>("GET", `/messages?${q}`);
        return json(await this.summaries(r.messages ?? []));
      }
      case "read_message": {
        const id = requireString(args, "id");
        const m = await this.api<GmailMessage>("GET", `/messages/${encodeURIComponent(id)}?format=full`);
        const parts = { text: [] as string[], html: [] as string[], files: [] as string[] };
        walk(m.payload, parts);
        const body = parts.text.length ? parts.text.join("\n") : htmlToText(parts.html.join("\n"));
        return json({
          id: m.id,
          from: header(m, "From"),
          to: header(m, "To"),
          cc: header(m, "Cc"),
          subject: header(m, "Subject"),
          date: header(m, "Date"),
          body: clip(body),
          attachments: parts.files,
        });
      }
      case "get_attachment": {
        const id = requireString(args, "id");
        const want = requireString(args, "name");
        const m = await this.api<GmailMessage>("GET", `/messages/${encodeURIComponent(id)}?format=full`);
        const found: GmailPart[] = [];
        const visit = (p?: GmailPart) => {
          if (!p) return;
          if (p.filename === want) found.push(p);
          for (const c of p.parts ?? []) visit(c);
        };
        visit(m.payload);
        const part = found[0];
        if (!part) throw new Error(`No attachment named ${want}`);
        if ((part.body?.size ?? 0) > MAX_DOWNLOAD_BYTES) throw new Error(`${want} is larger than 10 MB`);
        let data = part.body?.data;
        if (!data && part.body?.attachmentId) {
          const a = await this.api<{ data?: string }>(
            "GET",
            `/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(part.body.attachmentId)}`,
          );
          data = a.data;
        }
        if (!data) throw new Error(`${want} has no content`);
        return fileResult(want, part.mimeType, Buffer.from(data, "base64url"));
      }
      case "list_folders": {
        const r = await this.api<{ labels?: { id: string; name: string }[] }>("GET", "/labels");
        return json((r.labels ?? []).map((l) => ({ id: l.id, name: l.name })));
      }
      case "draft_reply": {
        const id = requireString(args, "id");
        const body = requireString(args, "body");
        const q = new URLSearchParams({ format: "metadata" });
        for (const h of ["From", "Reply-To", "To", "Cc", "Subject", "Message-ID", "References"])
          q.append("metadataHeaders", h);
        const m = await this.api<GmailMessage>("GET", `/messages/${encodeURIComponent(id)}?${q}`);
        const to = header(m, "Reply-To") || header(m, "From");
        const cc = args.replyAll ? [header(m, "To"), header(m, "Cc")].filter(Boolean).join(", ") : undefined;
        const subj = header(m, "Subject");
        const subject = /^re:/i.test(subj) ? subj : `Re: ${subj}`;
        const msgId = header(m, "Message-ID");
        const raw = rfc822(
          {
            To: to,
            Cc: cc,
            Subject: subject,
            "In-Reply-To": msgId,
            References: [header(m, "References"), msgId].filter(Boolean).join(" "),
          },
          body,
        );
        const r = await this.api<{ id: string }>("POST", "/drafts", { message: { raw, threadId: m.threadId } });
        return json({ draftId: r.id, to, subject });
      }
      case "send_message": {
        const to = checkAddresses(asList(args.to));
        if (!to.length) throw new Error("to is required");
        const cc = checkAddresses(asList(args.cc));
        const subject = requireString(args, "subject");
        const body = requireString(args, "body");
        let threadId: string | undefined;
        let inReplyTo: string | undefined;
        if (typeof args.inReplyToId === "string" && args.inReplyToId) {
          const m = await this.api<GmailMessage>(
            "GET",
            `/messages/${encodeURIComponent(args.inReplyToId)}?format=metadata&metadataHeaders=Message-ID`,
          );
          threadId = m.threadId;
          inReplyTo = header(m, "Message-ID") || undefined;
        }
        const raw = rfc822(
          {
            To: to.join(", "),
            Cc: cc.join(", ") || undefined,
            Subject: subject,
            "In-Reply-To": inReplyTo,
            References: inReplyTo,
          },
          body,
        );
        await this.api("POST", "/messages/send", { raw, ...(threadId ? { threadId } : {}) });
        return json({ sent: true, to });
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }
}

export const gmailConnector: BuiltinFactory = (d) => new Gmail(d);
