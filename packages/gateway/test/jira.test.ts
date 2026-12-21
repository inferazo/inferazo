import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adfToText, JIRA_KINDS, textToAdf } from "../src/connectors/jira";
import { call, expectWriteSwitch, openKind } from "./connector-harness";
import { type MockServer, startMock } from "./mock-server";

/** Jira Cloud (REST v3, ADF, Basic email:token) and Data Center (REST v2, text, Bearer PAT) against a stand-in. */
const def = JIRA_KINDS.jira!;
let jira: MockServer;
const CLOUD_AUTH = `Basic ${Buffer.from("ops@firm.example:cloud-token").toString("base64")}`;

const adfDescription = {
  type: "doc",
  version: 1,
  content: [
    {
      type: "paragraph",
      content: [
        { type: "text", text: "Printer on floor 2 " },
        { type: "text", text: "jams.", marks: [{ type: "strong" }] },
      ],
    },
    {
      type: "bulletList",
      content: [
        { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "tray 1" }] }] },
        { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "tray 2" }] }] },
      ],
    },
    {
      type: "paragraph",
      content: [{ type: "text", text: "Line one" }, { type: "hardBreak" }, { type: "text", text: "line two" }],
    },
  ],
};

const issue = (v: 2 | 3) => ({
  key: "OPS-12",
  fields: {
    summary: "Printer jams",
    status: { name: "To Do" },
    assignee: { displayName: "Ana Reyes" },
    reporter: { displayName: "Mo Osei" },
    priority: { name: "High" },
    issuetype: { name: "Task" },
    project: { key: "OPS" },
    labels: ["office"],
    created: "2026-12-01",
    updated: "2026-12-10",
    description: v === 3 ? adfDescription : "Printer on floor 2 jams.",
    comment: {
      comments: Array.from({ length: 7 }, (_, i) => ({
        author: { displayName: `P${i}` },
        created: `2026-12-0${i + 1}`,
        body:
          v === 3
            ? { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: `c${i}` }] }] }
            : `c${i}`,
      })),
    },
  },
});

beforeAll(async () => {
  jira = await startMock((r) => {
    const v = r.path.includes("/rest/api/3/") ? 3 : 2;
    const okAuth = v === 3 ? r.auth === CLOUD_AUTH : r.auth === "Bearer dc-pat";
    if (!okAuth) return { status: 401, json: { errorMessages: ["You are not authenticated"] } };
    const p = r.path.replace(/^\/jira\/rest\/api\/[23]/, "");
    if (r.method === "GET" && (p === "/search/jql" || p === "/search"))
      return { json: { issues: [{ key: "OPS-12", fields: issue(v).fields }] } };
    if (r.method === "GET" && p === "/issue/OPS-12") return { json: issue(v) };
    if (r.method === "GET" && p === "/issue/OPS-99")
      return {
        status: 404,
        json: { errorMessages: ["Issue does not exist or you do not have permission to see it."] },
      };
    if (r.method === "GET" && p.startsWith("/project/search"))
      return { json: { values: [{ key: "OPS", name: "Operations" }] } };
    if (r.method === "GET" && p === "/project")
      return {
        json: [
          { key: "OPS", name: "Operations" },
          { key: "HR", name: "People" },
        ],
      };
    if (r.method === "POST" && p === "/issue") return { status: 201, json: { id: "1", key: "OPS-13" } };
    if (r.method === "PUT" && p === "/issue/OPS-12") return { status: 204 };
    if (r.method === "POST" && p === "/issue/OPS-12/comment") return { status: 201, json: { id: "c9" } };
    if (r.method === "GET" && p === "/issue/OPS-12/transitions")
      return {
        json: {
          transitions: [
            { id: "21", name: "Start", to: { name: "In Progress" } },
            { id: "31", name: "Close", to: { name: "Done" } },
          ],
        },
      };
    if (r.method === "POST" && p === "/issue/OPS-12/transitions") return { status: 204 };
    if (r.method === "GET" && p === "/user/search")
      return v === 3
        ? {
            json: [
              { accountId: "acc-1", displayName: "Ana Reyes", emailAddress: "ana@firm.example" },
              { accountId: "acc-2", displayName: "Ana B", emailAddress: "anab@firm.example" },
            ],
          }
        : { json: [{ name: "ana", displayName: "Ana Reyes" }] };
    if (r.method === "PUT" && p === "/issue/OPS-12/assignee") return { status: 204 };
    return { status: 404, json: { errorMessages: [`no route ${r.method} ${r.path}`] } };
  });
});
afterAll(() => jira.close());

const cloud = (write = false) =>
  openKind(def, {
    config: { site: `${jira.url}/jira`, email: "ops@firm.example", ...(write ? { allowWrite: true } : {}) },
    secrets: { token: "cloud-token" },
  });
const dc = (write = false) =>
  openKind(def, {
    config: { site: `${jira.url}/jira`, ...(write ? { allowWrite: true } : {}) },
    secrets: { token: "dc-pat" },
  });
const last = () => jira.requests.at(-1)!;

describe("Jira", () => {
  it("has the write switch, setup and a probe", async () => {
    await expectWriteSwitch(def);
  });

  it("converts ADF to text and back", () => {
    expect(adfToText(adfDescription)).toBe("Printer on floor 2 jams.\n- tray 1\n- tray 2\nLine one\nline two");
    expect(textToAdf("Hello\nthere\n\nBye")).toEqual({
      type: "doc",
      version: 1,
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "Hello" }, { type: "hardBreak" }, { type: "text", text: "there" }],
        },
        { type: "paragraph", content: [{ type: "text", text: "Bye" }] },
      ],
    });
  });

  it("Cloud: searches with words as quoted JQL, reads ADF and the last comments, lists projects", async () => {
    const c = cloud();
    const s = await call(c, "search_issues", { query: 'printer "jam"', limit: 5 });
    expect(s[0]).toMatchObject({ key: "OPS-12", status: "To Do", link: `${jira.url}/jira/browse/OPS-12` });
    expect(last().path).toBe("/jira/rest/api/3/search/jql");
    expect(last().query.get("jql")).toBe('text ~ "printer \\"jam\\"" ORDER BY updated DESC');
    expect(last().query.get("maxResults")).toBe("5");
    await call(c, "search_issues", { jql: "project = OPS" });
    expect(last().query.get("jql")).toBe("project = OPS");
    const g = await call(c, "get_issue", { key: "ops-12" });
    expect(g.description).toContain("- tray 2");
    expect(g.comments.map((x: any) => x.text)).toEqual(["c2", "c3", "c4", "c5", "c6"]);
    expect(await call(c, "list_projects")).toEqual([{ key: "OPS", name: "Operations" }]);
    expect(last().auth).toBe(CLOUD_AUTH);
  });

  it("Data Center: Bearer token, REST v2, plain-text bodies", async () => {
    const c = dc(true);
    await call(c, "search_issues", {});
    expect(last().path).toBe("/jira/rest/api/2/search");
    expect(last().auth).toBe("Bearer dc-pat");
    expect((await call(c, "get_issue", { key: "OPS-12" })).description).toBe("Printer on floor 2 jams.");
    expect(await call(c, "list_projects", { limit: 1 })).toEqual([{ key: "OPS", name: "Operations" }]);
    await call(c, "add_comment", { key: "OPS-12", body: "On it" });
    expect(last().body).toEqual({ body: "On it" });
    expect(await call(c, "assign_issue", { key: "OPS-12", assignee: "ana" })).toMatchObject({ to: "Ana Reyes" });
    expect(last().body).toEqual({ name: "ana" });
  });

  it("refuses bad input before calling Jira, and shows Jira's own errors", async () => {
    const c = cloud(true);
    const n = jira.requests.length;
    await expect(c.callTool("get_issue", { key: "OPS 12; drop" })).rejects.toThrow(/OPS-12/);
    await expect(c.callTool("create_issue", { project: "o p s", summary: "x" })).rejects.toThrow(/project key/);
    await expect(c.callTool("update_issue", { key: "OPS-12" })).rejects.toThrow(/at least one/);
    await expect(c.callTool("update_issue", { key: "OPS-12", labels: ["two words"] })).rejects.toThrow(/no spaces/);
    expect(jira.requests.length).toBe(n);
    await expect(c.callTool("get_issue", { key: "OPS-99" })).rejects.toThrow(/HTTP 404 .*Issue does not exist/);
    const bad = openKind(def, {
      config: { site: `${jira.url}/jira`, email: "ops@firm.example" },
      secrets: { token: "wrong" },
    });
    await expect(bad.callTool("list_projects", {})).rejects.toThrow(/HTTP 401 .*not authenticated/);
    const noSite = openKind(def, { config: { site: "ftp://x" }, secrets: { token: "t" } });
    await expect(noSite.callTool("list_projects", {})).rejects.toThrow(/https/);
  });

  it("Cloud writes: create (ADF), update, comment, transition by name, assign by email; none without the switch", async () => {
    await expect(cloud().callTool("create_issue", { project: "OPS", summary: "x" })).rejects.toThrow(/switched off/);
    const c = cloud(true);
    const made = await call(c, "create_issue", {
      project: "ops",
      summary: "New laptop",
      description: "For Mo\n\nThanks",
      labels: ["it"],
    });
    expect(made).toEqual({ created: "OPS-13", link: `${jira.url}/jira/browse/OPS-13` });
    expect(last().body.fields).toMatchObject({ project: { key: "OPS" }, issuetype: { name: "Task" }, labels: ["it"] });
    expect(last().body.fields.description.content).toHaveLength(2);
    await call(c, "update_issue", { key: "OPS-12", priority: "Low", summary: "Printer jams (floor 2)" });
    expect(last()).toMatchObject({
      method: "PUT",
      body: { fields: { priority: { name: "Low" }, summary: "Printer jams (floor 2)" } },
    });
    await call(c, "add_comment", { key: "OPS-12", body: "Fixed" });
    expect(last().body.body.type).toBe("doc");
    expect(await call(c, "transition_issue", { key: "OPS-12", to: "done" })).toEqual({ moved: "OPS-12", to: "Done" });
    expect(last().body).toEqual({ transition: { id: "31" } });
    await expect(c.callTool("transition_issue", { key: "OPS-12", to: "Shipped" })).rejects.toThrow(
      /Possible: In Progress, Done/,
    );
    await call(c, "assign_issue", { key: "OPS-12", assignee: "ana@firm.example" });
    expect(last().body).toEqual({ accountId: "acc-1" });
    await call(c, "assign_issue", { key: "OPS-12", assignee: "none" });
    expect(last().body).toEqual({ accountId: null });
  });

  it("checks the typed address when added", async () => {
    await expect(def.checkConfig!({ site: "http://jira.internal" }, { mode: "saas" })).rejects.toThrow(/https/);
    expect(
      await def.checkConfig!({ site: "https://firm.atlassian.net/", email: "a@b.example" }, { mode: "onprem" }),
    ).toEqual({
      site: "https://firm.atlassian.net",
      email: "a@b.example",
    });
  });
});
