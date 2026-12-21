import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LINEAR_KINDS } from "../src/connectors/linear";
import { call, expectWriteSwitch, openKind } from "./connector-harness";
import { type MockServer, startMock } from "./mock-server";

/** Linear against a stand-in of its GraphQL endpoint: answers by the operation the query asks for. */
const def = LINEAR_KINDS.linear!;
let lin: MockServer;

const node = {
  id: "uuid-12",
  identifier: "ENG-12",
  title: "Login fails",
  url: "https://linear.app/firm/issue/ENG-12",
  priority: 2,
  updatedAt: "2026-12-10",
  state: { name: "Todo" },
  assignee: { name: "Ana", email: "ana@firm.example" },
  team: {
    key: "ENG",
    id: "team-1",
    states: {
      nodes: [
        { id: "st-1", name: "Todo" },
        { id: "st-2", name: "In Progress" },
      ],
    },
  },
};

beforeAll(async () => {
  lin = await startMock((r) => {
    if (r.path !== "/graphql" || r.method !== "POST") return { status: 404, text: "no" };
    if (r.auth !== "lin_api_test")
      return { status: 400, json: { errors: [{ message: "Authentication required, not authenticated" }] } };
    const q: string = r.body.query;
    const v = r.body.variables ?? {};
    if (q.includes("issues(filter")) return { json: { data: { issues: { nodes: [node] } } } };
    if (q.includes("issue(id") && !q.includes("mutation")) {
      if (v.id === "ENG-404")
        return { json: { data: { issue: null }, errors: [{ message: "Entity not found: Issue" }] } };
      return {
        json: {
          data: {
            issue: {
              ...node,
              description: "Steps: open the app",
              comments: { nodes: [{ body: "Seen it too", createdAt: "2026-12-11", user: { name: "Mo" } }] },
            },
          },
        },
      };
    }
    if (q.includes("teams(first"))
      return {
        json: {
          data: {
            teams: {
              nodes: [{ key: "ENG", name: "Engineering", states: { nodes: [{ name: "Todo" }, { name: "Done" }] } }],
            },
          },
        },
      };
    if (q.includes("teams(filter")) return { json: { data: { teams: { nodes: v.key === "ENG" ? [node.team] : [] } } } };
    if (q.includes("users(filter"))
      return { json: { data: { users: { nodes: v.email === "ana@firm.example" ? [{ id: "user-1" }] : [] } } } };
    if (q.includes("issueCreate"))
      return {
        json: {
          data: { issueCreate: { success: true, issue: { ...node, identifier: "ENG-13", title: v.input.title } } },
        },
      };
    if (q.includes("issueUpdate")) return { json: { data: { issueUpdate: { success: true, issue: node } } } };
    if (q.includes("commentCreate"))
      return { json: { data: { commentCreate: { success: true, comment: { id: "cm-1" } } } } };
    if (q.includes("issueArchive")) return { json: { data: { issueArchive: { success: true } } } };
    return { json: { errors: [{ message: "unknown operation" }] } };
  });
});
afterAll(() => lin.close());

const open = (write = false, token = "lin_api_test") =>
  openKind(def, { secrets: { token }, env: { LINEAR_API_BASE: lin.url }, config: write ? { allowWrite: true } : {} });
const last = () => lin.requests.at(-1)!;

describe("Linear", () => {
  it("has the write switch, setup and a probe", async () => {
    await expectWriteSwitch(def);
  });

  it("searches with variables only, reads an issue with comments, lists teams", async () => {
    const c = open();
    const s = await call(c, "search_issues", { query: 'login" } } evil', team: "eng", limit: 3 });
    expect(s).toEqual([
      {
        id: "ENG-12",
        title: "Login fails",
        state: "Todo",
        priority: 2,
        assignee: "Ana",
        team: "ENG",
        updated: "2026-12-10",
        link: node.url,
      },
    ]);
    expect(last().auth).toBe("lin_api_test");
    expect(last().body.query).not.toContain("evil");
    expect(last().body.variables).toEqual({
      filter: {
        or: [
          { title: { containsIgnoreCase: 'login" } } evil' } },
          { description: { containsIgnoreCase: 'login" } } evil' } },
        ],
        team: { key: { eq: "ENG" } },
      },
      first: 3,
    });
    const g = await call(c, "get_issue", { id: "ENG-12" });
    expect(g).toMatchObject({ description: "Steps: open the app", comments: [{ by: "Mo", text: "Seen it too" }] });
    expect(await call(c, "list_teams")).toEqual([{ key: "ENG", name: "Engineering", states: ["Todo", "Done"] }]);
  });

  it("refuses bad input before calling Linear and surfaces GraphQL errors (200 or 400)", async () => {
    const c = open(true);
    const n = lin.requests.length;
    await expect(c.callTool("get_issue", { id: "ENG 12 {" })).rejects.toThrow(/ENG-12/);
    await expect(c.callTool("search_issues", { team: "e n g" })).rejects.toThrow(/team key/);
    await expect(c.callTool("create_issue", { team: "ENG", title: "x", priority: 9 })).rejects.toThrow(/priority/);
    await expect(c.callTool("update_issue", { id: "ENG-12" })).rejects.toThrow(/at least one/);
    expect(lin.requests.length).toBe(n);
    await expect(c.callTool("get_issue", { id: "ENG-404" })).rejects.toThrow(/Entity not found/);
    await expect(open(false, "wrong").callTool("list_teams", {})).rejects.toThrow(/HTTP 400 .*Authentication required/);
  });

  it("creates, updates (state by name, assignee by email), comments and archives", async () => {
    await expect(open().callTool("archive_issue", { id: "ENG-12" })).rejects.toThrow(/switched off/);
    const c = open(true);
    const made = await call(c, "create_issue", {
      team: "ENG",
      title: "Add SSO",
      state: "In Progress",
      assignee: "ana@firm.example",
      priority: 1,
    });
    expect(made.created.id).toBe("ENG-13");
    expect(last().body.variables.input).toEqual({
      teamId: "team-1",
      title: "Add SSO",
      priority: 1,
      stateId: "st-2",
      assigneeId: "user-1",
    });
    await expect(c.callTool("create_issue", { team: "OPS", title: "x" })).rejects.toThrow(/No Linear team OPS/);
    await call(c, "update_issue", { id: "ENG-12", state: "todo", assignee: "none", title: "Login fails on iOS" });
    expect(last().body.variables).toEqual({
      id: "uuid-12",
      input: { title: "Login fails on iOS", stateId: "st-1", assigneeId: null },
    });
    await expect(c.callTool("update_issue", { id: "ENG-12", state: "Shipped" })).rejects.toThrow(
      /Possible: Todo, In Progress/,
    );
    await expect(c.callTool("update_issue", { id: "ENG-12", assignee: "nobody@x.example" })).rejects.toThrow(
      /No Linear user/,
    );
    expect(await call(c, "add_comment", { id: "ENG-12", body: "Fixed in 2.1" })).toEqual({
      comment: "cm-1",
      on: "ENG-12",
    });
    expect(last().body.variables).toEqual({ input: { issueId: "uuid-12", body: "Fixed in 2.1" } });
    expect(await call(c, "archive_issue", { id: "ENG-12" })).toMatchObject({ archived: "ENG-12" });
    expect(last().body.variables).toEqual({ id: "uuid-12" });
  });
});
