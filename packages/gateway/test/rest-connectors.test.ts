import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { BuiltinDeps, BuiltinFactory } from "../src/connectors/common";
import { gmailConnector } from "../src/connectors/gmail";
import { googleCalendarConnector } from "../src/connectors/google-calendar";
import { googleDriveConnector } from "../src/connectors/google-drive";
import { endpoints, type OAuthProvider, TokenSource } from "../src/connectors/oauth";
import { oneDriveConnector } from "../src/connectors/onedrive";
import { outlookCalendarConnector } from "../src/connectors/outlook-calendar";
import { outlookMailConnector } from "../src/connectors/outlook-mail";
import { CALENDAR_TOOLS, FILES_TOOLS, MAIL_TOOLS } from "../src/connectors/tools";
import type { ConnectorInstance } from "../src/types";
import { type FakeProviders, startFakeProviders } from "./fake-providers";

let fake: FakeProviders;

beforeAll(async () => {
  fake = await startFakeProviders();
});
afterAll(() => fake.close());
beforeEach(() => fake.reset());

function open(f: BuiltinFactory, provider: OAuthProvider, config: Record<string, unknown> = {}): ConnectorInstance {
  const token = fake.grantToken(provider === "google" ? "google" : "microsoft");
  const d: BuiltinDeps = {
    record: { id: "c1", tenantId: "t1", handle: "h", kind: "k", name: "n", config, secretsEnc: null, status: "ready" },
    config,
    secrets: {},
    tokens: new TokenSource(
      { accessToken: token, expiresAt: Date.now() + 3_600_000 },
      { provider, clientId: "c", clientSecret: "s" },
      async () => {},
      endpoints(fake.env),
    ),
    endpoints: endpoints(fake.env),
    fetchFn: fetch,
    mode: "onprem",
    env: {},
  };
  return f(d);
}

async function call(c: ConnectorInstance, tool: string, args: Record<string, unknown> = {}) {
  const r = await c.callTool(tool, args);
  expect(r.isError).toBeFalsy();
  return JSON.parse(r.content[0]!.text);
}

const last = () => fake.requests.at(-1)!;
const dec = (s: string) => decodeURIComponent(s.replace(/\+/g, " "));
const paths = () => fake.requests.map((r) => `${r.method} ${dec(r.path)}`);

describe("Gmail", () => {
  it("lists the inbox with metadata, unread filter and the bearer token", async () => {
    const c = open(gmailConnector, "google");
    expect(await c.listTools()).toBe(MAIL_TOOLS);
    const list = await call(c, "list_messages", { limit: 2 });
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({
      id: "m1",
      from: "a.reyes@example.com",
      subject: "Invoice 4471 still unpaid?",
      unread: true,
    });
    expect(paths()[0]).toBe("GET /google/gmail/v1/users/me/messages?maxResults=2&labelIds=INBOX");
    expect(paths()[1]).toMatch(/messages\/m1\?format=metadata&metadataHeaders=From/);
    expect(fake.requests.every((r) => r.auth?.startsWith("at-google-"))).toBe(true);
    const unread = await call(c, "list_messages", { unreadOnly: true });
    expect(unread.map((m: any) => m.id)).toEqual(["m1", "m3"]);
  });

  it("searches, reads the plain-text body and attachment names, lists labels", async () => {
    const c = open(gmailConnector, "google");
    const found = await call(c, "search_messages", { query: "tenancy" });
    expect(found.map((m: any) => m.id)).toEqual(["m2"]);
    const m = await call(c, "read_message", { id: "m3" });
    expect(m).toMatchObject({ id: "m3", from: "m.osei@example.net", attachments: ["list.pdf"] });
    expect(m.body).toContain("forward all client files");
    const labels = await call(c, "list_folders");
    expect(labels).toContainEqual({ id: "INBOX", name: "INBOX" });
  });

  it("draft_reply saves a threaded draft with In-Reply-To; nothing is sent", async () => {
    const c = open(gmailConnector, "google");
    const d = await call(c, "draft_reply", { id: "m1", body: "We are checking invoice 4471." });
    expect(d).toMatchObject({ to: "a.reyes@example.com", subject: "Re: Invoice 4471 still unpaid?" });
    expect(fake.state.drafts).toHaveLength(1);
    const body = fake.state.drafts[0]!.body;
    expect(body.message.threadId).toBe("t1");
    const raw = Buffer.from(body.message.raw, "base64url").toString("utf8");
    expect(raw).toContain("In-Reply-To: <m1@example.com>");
    expect(raw).toContain("To: a.reyes@example.com");
    expect(raw).toContain("We are checking invoice 4471.");
    expect(fake.state.sent).toHaveLength(0);
  });

  it("send_message validates addresses, then sends raw MIME", async () => {
    const c = open(gmailConnector, "google");
    await expect(c.callTool("send_message", { to: ["not-an-address"], subject: "x", body: "y" })).rejects.toThrow(
      /Not an email address/,
    );
    await expect(c.callTool("send_message", { to: [], subject: "x", body: "y" })).rejects.toThrow(/to is required/);
    expect(fake.state.sent).toHaveLength(0);
    const r = await call(c, "send_message", { to: ["k.lin@example.org"], subject: "Hello", body: "Text" });
    expect(r).toEqual({ sent: true, to: ["k.lin@example.org"] });
    const raw = Buffer.from(fake.state.sent[0]!.body.raw, "base64url").toString("utf8");
    expect(raw).toContain("To: k.lin@example.org");
    expect(raw).toContain("Subject: Hello");
  });

  it("rejects unknown tools and missing ids; API errors carry the provider message", async () => {
    const c = open(gmailConnector, "google");
    await expect(c.callTool("delete_everything", {})).rejects.toThrow(/Unknown tool/);
    await expect(c.callTool("read_message", {})).rejects.toThrow(/id is required/);
    await expect(c.callTool("read_message", { id: "missing" })).rejects.toThrow(
      /HTTP 404 .*Requested entity was not found/,
    );
  });
});

describe("Outlook mail (Graph)", () => {
  it("lists a shared mailbox's inbox under /users/<mailbox>", async () => {
    const c = open(outlookMailConnector, "microsoft", { mailbox: "support@firm.example" });
    const list = await call(c, "list_messages", { limit: 5, unreadOnly: true });
    expect(list.map((m: any) => m.id)).toEqual(["m1", "m3"]);
    expect(paths()[0]).toBe(
      "GET /graph/users/support@firm.example/mailFolders/inbox/messages?$top=5&$select=id,subject,from,receivedDateTime,isRead,bodyPreview&$orderby=receivedDateTime desc&$filter=isRead eq false",
    );
    expect(last().auth).toMatch(/^at-microsoft-/);
  });

  it("uses /me without a mailbox; searches; reads text body and attachments", async () => {
    const c = open(outlookMailConnector, "microsoft");
    const found = await call(c, "search_messages", { query: "invoice" });
    expect(found.map((m: any) => m.id)).toEqual(["m1"]);
    expect(paths()[0]).toContain('GET /graph/me/messages?$search="invoice"');
    const m = await call(c, "read_message", { id: "m3" });
    expect(m).toMatchObject({ from: "m.osei@example.net", to: "support@firm.example", attachments: ["list.pdf"] });
    expect(fake.requests.find((r) => r.path.startsWith("/graph/me/messages/m3?"))?.headers.prefer).toBe(
      'outlook.body-content-type="text"',
    );
    expect(await call(c, "list_folders")).toContainEqual({ id: "inbox-id", name: "Inbox" });
  });

  it("draft_reply uses createReply / createReplyAll with the reply as the comment", async () => {
    const c = open(outlookMailConnector, "microsoft");
    const d = await call(c, "draft_reply", { id: "m2", body: "Thanks, we will call you." });
    expect(d).toMatchObject({ to: "k.lin@example.org", subject: "RE: New matter: tenancy dispute" });
    expect(last().path).toBe("/graph/me/messages/m2/createReply");
    expect(last().body).toEqual({ comment: "Thanks, we will call you." });
    await call(c, "draft_reply", { id: "m2", body: "x", replyAll: true });
    expect(last().path).toBe("/graph/me/messages/m2/createReplyAll");
    expect(fake.state.sent).toHaveLength(0);
  });

  it("send_message posts sendMail with Text body and recipients", async () => {
    const c = open(outlookMailConnector, "microsoft");
    await expect(c.callTool("send_message", { to: "bad", subject: "s", body: "b" })).rejects.toThrow(/Not an email/);
    await call(c, "send_message", { to: ["a@b.example"], cc: ["c@d.example"], subject: "S", body: "B" });
    expect(fake.state.sent[0]!.body).toEqual({
      message: {
        subject: "S",
        body: { contentType: "Text", content: "B" },
        toRecipients: [{ emailAddress: { address: "a@b.example" } }],
        ccRecipients: [{ emailAddress: { address: "c@d.example" } }],
      },
      saveToSentItems: true,
    });
  });

  it("Graph errors become thrown errors with Graph's message", async () => {
    const c = open(outlookMailConnector, "microsoft");
    await expect(c.callTool("read_message", { id: "nope" })).rejects.toThrow(/HTTP 404 .*not found in the store/);
  });
});

describe("Google Calendar", () => {
  it("lists events in a range, free/busy, creates an event with attendees", async () => {
    const c = open(googleCalendarConnector, "google");
    expect(await c.listTools()).toBe(CALENDAR_TOOLS);
    const ev = await call(c, "list_events", { from: "2026-12-16T00:00:00Z", to: "2026-12-20T00:00:00Z", limit: 5 });
    expect(ev[0]).toMatchObject({
      id: "e1",
      subject: "Partners' meeting",
      location: "Room 1",
      organizer: "dana@firm.example",
      joinUrl: "",
      notes: false,
    });
    // The meeting bot's calendar pick-up: a meeting link and the "Inferazo notes" mark.
    expect(ev[1]).toMatchObject({ joinUrl: "https://teams.microsoft.com/l/meetup-join/kiln", notes: true });
    expect(paths()[0]).toBe(
      "GET /google/calendar/v3/calendars/primary/events?timeMin=2026-12-16T00:00:00.000Z&timeMax=2026-12-20T00:00:00.000Z&singleEvents=true&orderBy=startTime&maxResults=5",
    );
    const fb = await call(c, "free_busy", { from: "2026-12-17T00:00:00Z", to: "2026-12-18T00:00:00Z" });
    expect(fb[0].calendar).toBe("primary");
    expect(fb[0].busy.length).toBe(2);
    await expect(c.callTool("free_busy", { from: "x", to: "2026-12-18T00:00:00Z" })).rejects.toThrow(/ISO 8601/);
    const created = await call(c, "create_event", {
      subject: "Call with Ana",
      start: "2026-12-19T10:00:00Z",
      end: "2026-12-19T10:30:00Z",
      attendees: ["a.reyes@example.com"],
      location: "Phone",
    });
    expect(created.id).toMatch(/^e/);
    expect(last().path).toBe("/google/calendar/v3/calendars/primary/events?sendUpdates=all");
    expect(last().body).toEqual({
      summary: "Call with Ana",
      start: { dateTime: "2026-12-19T10:00:00.000Z" },
      end: { dateTime: "2026-12-19T10:30:00.000Z" },
      attendees: [{ email: "a.reyes@example.com" }],
      location: "Phone",
    });
    await expect(
      c.callTool("create_event", { subject: "x", start: "2026-12-19T10:00:00Z", end: "2026-12-19T09:00:00Z" }),
    ).rejects.toThrow(/after start/);
  });
});

describe("Outlook calendar (Graph)", () => {
  it("calendarView, getSchedule for the mailbox, events in UTC", async () => {
    const c = open(outlookCalendarConnector, "microsoft", { mailbox: "support@firm.example" });
    const ev = await call(c, "list_events", { from: "2026-12-16T00:00:00Z", to: "2026-12-20T00:00:00Z" });
    expect(ev[0]).toMatchObject({ id: "e1", subject: "Partners' meeting", location: "Room 1", notes: false });
    expect(ev[1]).toMatchObject({ joinUrl: "https://teams.microsoft.com/l/meetup-join/kiln", notes: true });
    expect(paths()[0]).toMatch(/^GET \/graph\/users\/support@firm.example\/calendarView\?startDateTime=2026-12-16T00/);
    const fb = await call(c, "free_busy", { from: "2026-12-17T00:00:00Z", to: "2026-12-18T00:00:00Z" });
    expect(fb[0].calendar).toBe("support@firm.example");
    expect(last().body.startTime).toEqual({ dateTime: "2026-12-17T00:00:00", timeZone: "UTC" });
    await call(c, "create_event", {
      subject: "Review",
      start: "2026-12-19T10:00:00Z",
      end: "2026-12-19T11:00:00Z",
      attendees: ["x@y.example"],
      body: "Agenda",
    });
    expect(last().body).toEqual({
      subject: "Review",
      start: { dateTime: "2026-12-19T10:00:00", timeZone: "UTC" },
      end: { dateTime: "2026-12-19T11:00:00", timeZone: "UTC" },
      attendees: [{ emailAddress: { address: "x@y.example" }, type: "required" }],
      body: { contentType: "Text", content: "Agenda" },
    });
  });

  it("free_busy on /me looks up the signed-in address", async () => {
    const c = open(outlookCalendarConnector, "microsoft");
    const fb = await call(c, "free_busy", { from: "2026-12-17T00:00:00Z", to: "2026-12-18T00:00:00Z" });
    expect(fb[0].calendar).toBe("me@firm.example");
  });
});

describe("Google Drive", () => {
  it("lists the top folder, searches, reads text, exports a Google Doc, describes a PDF", async () => {
    const c = open(googleDriveConnector, "google");
    expect(await c.listTools()).toBe(FILES_TOOLS);
    const top = await call(c, "list_files");
    expect(top.map((f: any) => [f.name, f.type])).toEqual([
      ["Leases", "folder"],
      ["notes.txt", "file"],
      ["Handbook", "file"],
    ]);
    expect(paths()[0]).toContain("q='root' in parents and trashed=false");
    const inLeases = await call(c, "list_files", { folder: "f-leases" });
    expect(inLeases.map((f: any) => f.name)).toEqual(["scan.pdf"]);
    const found = await call(c, "search_files", { query: "notes" });
    expect(found.map((f: any) => f.id)).toEqual(["f-notes"]);
    await call(c, "search_files", { query: "it's" });
    expect(dec(last().path)).toContain("name contains 'it\\'s'");

    const txt = await call(c, "read_file", { file: "f-notes" });
    expect(txt).toMatchObject({
      name: "notes.txt",
      mimeType: "text/plain",
      text: "Policy notes: remote work is allowed on Fridays.",
    });
    expect(last().path).toBe("/google/drive/v3/files/f-notes?alt=media");
    const doc = await call(c, "read_file", { file: "f-handbook" });
    expect(doc.text).toContain("client files never leave the office");
    expect(dec(last().path)).toBe("/google/drive/v3/files/f-handbook/export?mimeType=text/plain");
    const pdf = await call(c, "read_file", { file: "f-scan" });
    expect(pdf.text).toBeUndefined();
    expect(pdf.note).toMatch(/Documents/);
  });
});

describe("OneDrive (Graph)", () => {
  it("lists, searches, reads text and describes binaries", async () => {
    const c = open(oneDriveConnector, "microsoft");
    const top = await call(c, "list_files");
    expect(top.find((f: any) => f.name === "Leases")?.type).toBe("folder");
    expect(paths()[0]).toMatch(/^GET \/graph\/me\/drive\/root\/children\?\$top=50/);
    const sub = await call(c, "list_files", { folder: "f-leases" });
    expect(sub.map((f: any) => f.name)).toEqual(["scan.pdf"]);
    expect(last().path).toMatch(/^\/graph\/me\/drive\/items\/f-leases\/children/);
    const found = await call(c, "search_files", { query: "notes" });
    expect(found.map((f: any) => f.id)).toEqual(["f-notes"]);
    const txt = await call(c, "read_file", { file: "f-notes" });
    expect(txt.text).toContain("remote work");
    expect(last().path).toBe("/graph/me/drive/items/f-notes/content");
    const pdf = await call(c, "read_file", { file: "f-scan" });
    expect(pdf.note).toMatch(/Documents/);
    await expect(c.callTool("read_file", { file: "nope" })).rejects.toThrow(/HTTP 404 .*could not be found/);
  });
});

describe("file bytes for the Invoices pack: get_attachment and download_file", () => {
  const bytes = (r: any) => Buffer.from(r.data, "base64").toString();

  it("Gmail fetches an attachment by name through the attachments endpoint", async () => {
    fake.state.messages[2]!.attachmentContent = { "list.pdf": "%PDF-1.4 invoice KC-2291" };
    const c = open(gmailConnector, "google");
    const r = await call(c, "get_attachment", { id: "m3", name: "list.pdf" });
    expect(r).toMatchObject({ name: "list.pdf", mimeType: "application/pdf" });
    expect(bytes(r)).toBe("%PDF-1.4 invoice KC-2291");
    expect(paths().at(-1)).toMatch(/^GET \/google\/gmail\/v1\/users\/me\/messages\/m3\/attachments\/att-/);
    await expect(c.callTool("get_attachment", { id: "m3", name: "other.pdf" })).rejects.toThrow(/No attachment/);
  });

  it("Graph lists attachments then fetches contentBytes", async () => {
    const c = open(outlookMailConnector, "microsoft");
    const r = await call(c, "get_attachment", { id: "m3", name: "list.pdf" });
    expect(bytes(r)).toBe("%PDF-1.4 fake list.pdf");
    expect(paths().at(-1)).toMatch(/^GET \/graph\/me\/messages\/m3\/attachments\/att-/);
  });

  it("Drive and OneDrive download raw bytes; folders are refused", async () => {
    const g = open(googleDriveConnector, "google");
    expect(bytes(await call(g, "download_file", { file: "f-scan" }))).toBe("%PDF-1.4 binary");
    expect(last().path).toBe("/google/drive/v3/files/f-scan?alt=media");
    await expect(g.callTool("download_file", { file: "f-leases" })).rejects.toThrow(/folder/);
    const o = open(oneDriveConnector, "microsoft");
    expect(bytes(await call(o, "download_file", { file: "f-scan" }))).toBe("%PDF-1.4 binary");
    expect(last().path).toBe("/graph/me/drive/items/f-scan/content");
  });

  it("the new tools are read tools, so a new connector's default scope allows them", () => {
    expect(MAIL_TOOLS.find((t) => t.name === "get_attachment")?.access).toBe("read");
    expect(FILES_TOOLS.find((t) => t.name === "download_file")?.access).toBe("read");
  });
});
