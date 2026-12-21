import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOTION_KINDS, notionId } from "../src/connectors/notion";
import { call, expectWriteSwitch, openKind } from "./connector-harness";
import { type MockServer, startMock } from "./mock-server";

/** Notion against a stand-in of its v1 API: search, pages, paginated block children, database queries. */
const def = NOTION_KINDS.notion!;
let no: MockServer;
const PAGE = "1a2b3c4d5e6f40718293a4b5c6d7e8f9";
const PAGE_ID = "1a2b3c4d-5e6f-4071-8293-a4b5c6d7e8f9";
const DB_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const rt = (t: string) => [{ type: "text", plain_text: t, text: { content: t } }];

const pageObj = {
  object: "page",
  id: PAGE_ID,
  url: `https://www.notion.so/Onboarding-${PAGE}`,
  last_edited_time: "2026-12-10T10:00:00Z",
  properties: {
    Name: { type: "title", title: rt("Onboarding") },
    Status: { type: "status", status: { name: "Live" } },
    Tags: { type: "multi_select", multi_select: [{ name: "hr" }, { name: "it" }] },
    Empty: { type: "rich_text", rich_text: [] },
  },
};

beforeAll(async () => {
  no = await startMock((r) => {
    if (r.headers["notion-version"] !== "2022-06-28")
      return {
        status: 400,
        json: { object: "error", code: "missing_version", message: "Notion-Version header failed validation" },
      };
    if (r.auth !== "Bearer ntn_test")
      return { status: 401, json: { object: "error", code: "unauthorized", message: "API token is invalid." } };
    if (r.method === "POST" && r.path === "/v1/search")
      return {
        json: {
          results: [
            pageObj,
            {
              object: "database",
              id: DB_ID,
              title: rt("Clients"),
              url: "https://www.notion.so/db",
              last_edited_time: "2026-12-01",
            },
          ],
          has_more: false,
        },
      };
    if (r.method === "GET" && r.path === `/v1/pages/${PAGE_ID}`) return { json: pageObj };
    if (r.method === "GET" && r.path === `/v1/blocks/${PAGE_ID}/children`) {
      if (!r.query.get("start_cursor"))
        return {
          json: {
            results: [
              { id: "b1", type: "heading_1", heading_1: { rich_text: rt("Welcome") } },
              { id: "b2", type: "paragraph", paragraph: { rich_text: rt("Read this first.") } },
              { id: "b3", type: "to_do", to_do: { rich_text: rt("Get a laptop"), checked: true } },
              { id: "b4", type: "unsupported", unsupported: {} },
            ],
            has_more: true,
            next_cursor: "cur-2",
          },
        };
      return {
        json: {
          results: [
            { id: "b5", type: "bulleted_list_item", bulleted_list_item: { rich_text: rt("Badge") } },
            { id: "b6", type: "child_page", child_page: { title: "IT policy" } },
            { id: "b7", type: "divider", divider: {} },
          ],
          has_more: false,
          next_cursor: null,
        },
      };
    }
    if (r.method === "GET" && r.path === "/v1/pages/00000000-0000-4000-8000-000000000404")
      return {
        status: 404,
        json: {
          object: "error",
          code: "object_not_found",
          message:
            "Could not find page with ID: 0000. Make sure the relevant pages and databases are shared with your integration.",
        },
      };
    if (r.method === "POST" && r.path === `/v1/databases/${DB_ID}/query`)
      return { json: { results: [pageObj], has_more: true } };
    if (r.method === "GET" && r.path === `/v1/databases/${DB_ID}`)
      return { json: { object: "database", properties: { Client: { type: "title" }, Stage: { type: "select" } } } };
    if (r.method === "POST" && r.path === "/v1/pages")
      return { json: { id: "new-page", url: "https://www.notion.so/new" } };
    if (r.method === "PATCH" && r.path === `/v1/blocks/${PAGE_ID}/children`) return { json: { results: [] } };
    if (r.method === "PATCH" && r.path === `/v1/pages/${PAGE_ID}`) return { json: { id: PAGE_ID } };
    return { status: 404, json: { object: "error", message: `no route ${r.method} ${r.path}` } };
  });
});
afterAll(() => no.close());

const open = (write = false, token = "ntn_test") =>
  openKind(def, {
    secrets: { token },
    env: { NOTION_API_BASE: `${no.url}/v1` },
    config: write ? { allowWrite: true } : {},
  });
const last = () => no.requests.at(-1)!;

describe("Notion", () => {
  it("has the write switch, setup and a probe", async () => {
    await expectWriteSwitch(def);
  });

  it("takes ids, dashed ids and links", () => {
    expect(notionId(PAGE)).toBe(PAGE_ID);
    expect(notionId(PAGE_ID)).toBe(PAGE_ID);
    expect(notionId(`https://www.notion.so/firm/Onboarding-${PAGE}?pvs=4`)).toBe(PAGE_ID);
    expect(() => notionId("../../users")).toThrow(/Notion page id/);
  });

  it("searches pages and databases by title", async () => {
    const s = await call(open(), "search", { query: "onb", kind: "page", limit: 5 });
    expect(s[0]).toMatchObject({ id: PAGE_ID, kind: "page", title: "Onboarding" });
    expect(s[1]).toMatchObject({ kind: "database", title: "Clients" });
    expect(last().body).toMatchObject({ query: "onb", filter: { property: "object", value: "page" }, page_size: 5 });
  });

  it("reads a page as text across block pages", async () => {
    const p = await call(open(), "read_page", { page: pageObj.url });
    expect(p.title).toBe("Onboarding");
    expect(p.properties).toEqual({ Name: "Onboarding", Status: "Live", Tags: "hr, it" });
    expect(p.text).toBe(`# Welcome\nRead this first.\n[x] Get a laptop\n- Badge\n[page: IT policy] (b6)\n---`);
    expect(
      no.requests
        .filter((r) => r.path.endsWith("/children"))
        .at(-1)!
        .query.get("start_cursor"),
    ).toBe("cur-2");
    expect(p.note).toBeUndefined();
  });

  it("queries a database with a filter and sorts", async () => {
    const r = await call(open(), "query_database", {
      database: DB_ID,
      filter: { property: "Stage", select: { equals: "Won" } },
      sorts: [{ timestamp: "last_edited_time", direction: "descending" }],
    });
    expect(r.more).toBe(true);
    expect(r.rows[0].properties.Status).toBe("Live");
    expect(last().body).toMatchObject({ filter: { property: "Stage" }, page_size: 20 });
  });

  it("refuses bad input before calling Notion, and shows Notion's own errors", async () => {
    const c = open(true);
    const n = no.requests.length;
    await expect(c.callTool("query_database", { database: DB_ID, filter: "Stage = Won" })).rejects.toThrow(
      /filter must be an object/,
    );
    await expect(c.callTool("query_database", { database: DB_ID, sorts: "x" })).rejects.toThrow(/sorts/);
    await expect(c.callTool("create_page", { parent: PAGE, title: "x", properties: { A: {} } })).rejects.toThrow(
      /database/,
    );
    await expect(c.callTool("update_page", { page: PAGE })).rejects.toThrow(/title or properties/);
    expect(no.requests.length).toBe(n);
    await expect(c.callTool("read_page", { page: "00000000000040008000000000000404" })).rejects.toThrow(
      /HTTP 404 .*shared with your integration/,
    );
    await expect(open(false, "bad").callTool("search", {})).rejects.toThrow(/HTTP 401 .*API token is invalid/);
  });

  it("creates pages and database rows, appends text, updates and archives", async () => {
    await expect(open().callTool("archive_page", { page: PAGE })).rejects.toThrow(/switched off/);
    const c = open(true);
    expect(await call(c, "create_page", { parent: PAGE, title: "Notes", text: "One\n\nTwo" })).toEqual({
      created: "new-page",
      link: "https://www.notion.so/new",
    });
    expect(last().body).toMatchObject({
      parent: { page_id: PAGE_ID },
      properties: { title: { title: [{ text: { content: "Notes" } }] } },
    });
    expect(last().body.children).toHaveLength(2);
    await call(c, "create_page", {
      parent: DB_ID,
      parentType: "database",
      title: "Acme",
      properties: { Stage: { select: { name: "Lead" } } },
    });
    expect(last().body).toMatchObject({
      parent: { database_id: DB_ID },
      properties: { Client: { title: [{ text: { content: "Acme" } }] }, Stage: { select: { name: "Lead" } } },
    });
    expect(await call(c, "append_page_text", { page: PAGE, text: "x".repeat(4500) })).toEqual({
      appended: 3,
      to: PAGE_ID,
    });
    await call(c, "update_page", { page: PAGE, title: "Onboarding 2027" });
    expect(last().body).toEqual({
      properties: { Name: { title: [{ type: "text", text: { content: "Onboarding 2027" } }] } },
    });
    await call(c, "archive_page", { page: PAGE });
    expect(last()).toMatchObject({ method: "PATCH", body: { archived: true } });
  });
});
