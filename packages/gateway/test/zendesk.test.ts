import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { basicAuth } from "../src/connectors/fields";
import { ZENDESK_KINDS, zendeskSubdomain } from "../src/connectors/zendesk";
import { call, expectWriteSwitch, openKind } from "./connector-harness";
import { type MockServer, startMock } from "./mock-server";

/** Zendesk Support against a stand-in of its REST API (v2). */
const def = ZENDESK_KINDS.zendesk!;
const AUTH = basicAuth("bot@firm.example/token", "zd-token");
let zd: MockServer;

beforeAll(async () => {
  zd = await startMock((r) => {
    if (r.auth !== AUTH) return { status: 401, json: { error: "Couldn't authenticate you" } };
    if (r.path === "/api/v2/search.json")
      return {
        json: {
          count: 1,
          results: [
            {
              id: 42,
              subject: "Printer jam",
              status: "open",
              priority: "high",
              tags: ["hw"],
              updated_at: "2026-12-10",
            },
          ],
        },
      };
    if (r.method === "GET" && r.path === "/api/v2/tickets/42.json")
      return {
        json: { ticket: { id: 42, subject: "Printer jam", status: "open", requester_id: 7, created_at: "2026-12-09" } },
      };
    if (r.method === "GET" && r.path === "/api/v2/tickets/42/comments.json")
      return {
        json: {
          comments: [
            { id: 1, author_id: 7, public: true, plain_body: "It jams again", created_at: "2026-12-09" },
            { id: 2, author_id: 9, public: false, plain_body: "Check the toner", created_at: "2026-12-10" },
          ],
        },
      };
    if (r.method === "GET" && r.path === "/api/v2/tickets/404.json")
      return { status: 404, json: { error: "RecordNotFound", description: "Not found" } };
    if (r.method === "POST" && r.path === "/api/v2/tickets.json")
      return { status: 201, json: { ticket: { id: 50, subject: r.body.ticket.subject, status: "new" } } };
    if (r.method === "PUT" && r.path === "/api/v2/tickets/42.json")
      return {
        json: { ticket: { id: 42, subject: "Printer jam", status: r.body.ticket.status ?? "open", ...r.body.ticket } },
      };
    if (r.method === "DELETE" && r.path === "/api/v2/tickets/42.json") return { status: 204 };
    return { status: 404, json: { error: `no route ${r.method} ${r.path}` } };
  });
});
afterAll(() => zd.close());

const open = (config: Record<string, unknown> = {}, token = "zd-token") =>
  openKind(def, {
    config: { subdomain: "firm", email: "bot@firm.example", ...config },
    secrets: { token },
    env: { ZENDESK_API_BASE: zd.url },
  });

describe("Zendesk", () => {
  it("offers writes only with Allow changes on; a public reply is a send for the bots", async () => {
    await expectWriteSwitch(def);
    // The name rules of packages/bots effectOf (not imported: the bots package is slow to load here).
    const send = /(^|_)(send|reply|forward)(_|$)/;
    expect(send.test("reply_to_ticket")).toBe(true);
    expect(send.test("add_internal_note")).toBe(false);
    expect(/(^|_)(delete|remove|trash|purge)(_|$)/.test("delete_ticket")).toBe(true);
  });

  it("searches tickets on tickets only, with colons and quotes dropped from the words", async () => {
    const r = await call(open(), "search_tickets", { query: 'jam" type:user', status: "open", limit: 5 });
    expect(r).toEqual({
      count: 1,
      tickets: [
        { id: 42, subject: "Printer jam", status: "open", priority: "high", tags: ["hw"], updated: "2026-12-10" },
      ],
    });
    const q = zd.requests.at(-1)!.query;
    expect(q.get("query")).toBe("type:ticket status:open jam  type user");
    expect(q.get("per_page")).toBe("5");
    expect(zd.requests.at(-1)!.auth).toBe(AUTH);
  });

  it("reads a ticket with its conversation, internal notes marked", async () => {
    const t = await call(open(), "get_ticket", { id: 42 });
    expect(t).toMatchObject({ id: 42, requesterId: 7 });
    expect(t.conversation.map((c: any) => c.kind)).toEqual(["public", "internal note"]);
    await expect(open().callTool("get_ticket", { id: 404 })).rejects.toThrow(/HTTP 404 .*Not found/);
    await expect(open({}, "wrong").callTool("get_ticket", { id: 42 })).rejects.toThrow(/HTTP 401 .*authenticate/);
  });

  it("refuses bad input before calling Zendesk", async () => {
    const n = zd.requests.length;
    await expect(open().callTool("get_ticket", { id: "42; DROP" })).rejects.toThrow(/whole number/);
    await expect(open().callTool("search_tickets", { status: "lost" })).rejects.toThrow(/status/);
    await expect(open({ allowWrite: true }).callTool("update_ticket", { id: 42 })).rejects.toThrow(
      /Say what to change/,
    );
    expect(zd.requests.length).toBe(n);
  });

  it("creates, changes, replies, notes and deletes with changes allowed; never without", async () => {
    await expect(open().callTool("reply_to_ticket", { id: 42, body: "x" })).rejects.toThrow(/switched off/);
    const c = open({ allowWrite: true });
    const made = await call(c, "create_ticket", {
      subject: "New laptop",
      body: "Please order",
      requesterEmail: "ana@firm.example",
      priority: "low",
    });
    expect(made.created).toMatchObject({ id: 50 });
    expect(zd.requests.at(-1)!.body).toEqual({
      ticket: {
        subject: "New laptop",
        comment: { body: "Please order" },
        requester: { email: "ana@firm.example" },
        priority: "low",
      },
    });
    await call(c, "update_ticket", { id: 42, status: "pending", assigneeId: 9, tags: ["printer issue"] });
    expect(zd.requests.at(-1)!.body).toEqual({
      ticket: { status: "pending", assignee_id: 9, tags: ["printer_issue"] },
    });
    await call(c, "reply_to_ticket", { id: 42, body: "Fixed", status: "solved" });
    expect(zd.requests.at(-1)!.body).toEqual({
      ticket: { comment: { body: "Fixed", public: true }, status: "solved" },
    });
    await call(c, "add_internal_note", { id: 42, body: "Toner swapped" });
    expect(zd.requests.at(-1)!.body).toEqual({ ticket: { comment: { body: "Toner swapped", public: false } } });
    expect(await call(c, "delete_ticket", { id: 42 })).toMatchObject({ deleted: 42 });
  });

  it("takes the subdomain however it was typed and refuses anything else", async () => {
    expect(zendeskSubdomain("https://Firm.zendesk.com/agent")).toBe("firm");
    expect(await def.checkConfig!({ subdomain: "firm.zendesk.com", email: "a@b.example" }, { mode: "saas" })).toEqual({
      subdomain: "firm",
      email: "a@b.example",
    });
    expect(() => zendeskSubdomain("evil.example/x")).toThrow(/subdomain/);
    expect(() => zendeskSubdomain("a..b")).toThrow();
  });
});
