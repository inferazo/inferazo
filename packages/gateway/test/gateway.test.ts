import { beforeEach, describe, expect, it } from "vitest";
import {
  type ConnectorInstance,
  type ConnectorRecord,
  decide,
  defaultScope,
  Gateway,
  GatewayError,
  handleMcpPost,
  MemoryStore,
  type Principal,
  summariseArgs,
  type ToolDef,
} from "../src";

/**
 * The gateway's rules with an in-memory store and stand-in connectors: tenant isolation, scopes, caps,
 * approvals and the activity log. The Postgres store gets the same checks through HTTP in
 * tests/integration/connectors.test.ts.
 */
const TOOLS: ToolDef[] = [
  { name: "list_items", description: "list", access: "read", inputSchema: { type: "object" } },
  { name: "draft_reply", description: "draft", access: "write", inputSchema: { type: "object" } },
  { name: "send_message", description: "send", access: "write", cap: "send", inputSchema: { type: "object" } },
  { name: "delete_all", description: "delete", access: "write", inputSchema: { type: "object" } },
];

/** A stand-in connector that remembers every call it ran and answers with its tenant's own data. */
function fakeConnector(owner: string, calls: { tenant: string; tool: string; args: unknown }[]): ConnectorInstance {
  return {
    listTools: async () => TOOLS,
    callTool: async (tool, args) => {
      calls.push({ tenant: owner, tool, args });
      if (args.fail) return { content: [{ type: "text", text: "boom" }], isError: true };
      return { content: [{ type: "text", text: `${owner}:${tool}:secret-data-of-${owner}` }] };
    },
  };
}

const conn = (tenantId: string, id: string, handle: string): ConnectorRecord => ({
  id,
  tenantId,
  handle,
  kind: "fake",
  name: `CRM of ${tenantId}`,
  config: {},
  secretsEnc: null,
  status: "ready",
});

const userA: Principal = {
  key: "user:ua",
  kind: "user",
  id: "ua",
  label: "ann@a.example",
  userId: "ua",
  email: "ann@a.example",
};
const userB: Principal = {
  key: "user:ub",
  kind: "user",
  id: "ub",
  label: "bob@b.example",
  userId: "ub",
  email: "bob@b.example",
};
const botA: Principal = { key: "bot:ba", kind: "bot", id: "ba", label: "Research" };

let store: MemoryStore;
let calls: { tenant: string; tool: string; args: unknown }[];
let gw: Gateway;
let now: Date;

beforeEach(() => {
  store = new MemoryStore();
  calls = [];
  now = new Date("2026-12-16T10:00:00Z");
  store.connectors.push(conn("A", "ca", "crm"), conn("B", "cb", "crm"), conn("A", "ca2", "mail"));
  store.scopes.push(
    {
      tenantId: "A",
      connectorId: "ca",
      principal: "users",
      access: "read",
      tools: ["list_items"],
      approvalTools: [],
      caps: {},
    },
    {
      tenantId: "B",
      connectorId: "cb",
      principal: "users",
      access: "read",
      tools: ["list_items"],
      approvalTools: [],
      caps: {},
    },
    {
      tenantId: "A",
      connectorId: "ca",
      principal: "bot:ba",
      access: "readwrite",
      tools: ["list_items", "draft_reply", "send_message"],
      approvalTools: ["draft_reply"],
      caps: { send: 2 },
    },
  );
  // The opener looks the instance up by the record's own tenant: a connector only ever runs for its tenant.
  gw = new Gateway(
    store,
    async (r) => fakeConnector(r.tenantId, calls),
    () => now,
  );
});

describe("tenant isolation", () => {
  it("lists only the caller's tenant's tools", async () => {
    const a = await gw.listTools("A", userA);
    const b = await gw.listTools("B", userB);
    expect(a.map((t) => t.name)).toEqual(["crm__list_items"]);
    expect(b.map((t) => t.name)).toEqual(["crm__list_items"]);
    expect(a[0]?.connectorId).toBe("ca");
    expect(b[0]?.connectorId).toBe("cb");
  });

  it("tenant B calling the same tool name runs B's connector, never A's", async () => {
    const r = await gw.callTool("B", userB, "crm__list_items", {});
    expect(r.content[0]?.text).toBe("B:list_items:secret-data-of-B");
    expect(calls).toEqual([{ tenant: "B", tool: "list_items", args: {} }]);
  });

  it("tenant B cannot reach a connector that exists only in A", async () => {
    await expect(gw.callTool("B", userB, "mail__list_items", {})).rejects.toMatchObject({ code: "not_found" });
    expect(calls).toEqual([]);
  });

  it("A's scope rows never apply to B, even for a principal with the same key", async () => {
    const sameKeyInB: Principal = { ...botA };
    await expect(gw.callTool("B", sameKeyInB, "crm__list_items", {})).rejects.toMatchObject({ code: "denied" });
    expect(await gw.listTools("B", sameKeyInB)).toEqual([]);
  });

  it("B cannot approve or see A's held calls", async () => {
    const e = await gw.callTool("A", botA, "crm__draft_reply", { id: "1", body: "hi" }).catch((x) => x);
    expect(e).toBeInstanceOf(GatewayError);
    await expect(gw.approve("B", e.approvalId, userB, botA)).rejects.toMatchObject({ code: "not_found" });
    await expect(gw.reject("B", e.approvalId, userB)).rejects.toMatchObject({ code: "not_found" });
    expect((await store.getApproval("A", e.approvalId))?.status).toBe("pending");
  });

  it("logs each call under the caller's tenant only", async () => {
    await gw.callTool("A", userA, "crm__list_items", {});
    await gw.callTool("B", userB, "crm__list_items", {});
    expect(store.calls.map((c) => [c.tenantId, c.connector.tenantId])).toEqual([
      ["A", "A"],
      ["B", "B"],
    ]);
  });
});

describe("scopes", () => {
  it("hides and refuses tools that are not on the allow-list", async () => {
    expect((await gw.listTools("A", userA)).map((t) => t.tool)).toEqual(["list_items"]);
    await expect(gw.callTool("A", userA, "crm__delete_all", {})).rejects.toMatchObject({ code: "denied" });
    expect(calls).toEqual([]);
  });

  it("refuses write tools on a read-only scope even when listed", async () => {
    store.scopes[0]!.tools.push("draft_reply");
    expect(decide(store.scopes[0], TOOLS[1]!)).toMatchObject({ allow: false });
    await expect(gw.callTool("A", userA, "crm__draft_reply", {})).rejects.toThrow(/read-only/);
    expect((await gw.listTools("A", userA)).map((t) => t.tool)).toEqual(["list_items"]);
  });

  it("a person's own scope row wins over the every-member row", async () => {
    store.scopes.push({
      tenantId: "A",
      connectorId: "ca",
      principal: "user:ua",
      access: "read",
      tools: [],
      approvalTools: [],
      caps: {},
    });
    await expect(gw.callTool("A", userA, "crm__list_items", {})).rejects.toMatchObject({ code: "denied" });
  });

  it("refuses calls when the connector is not ready", async () => {
    store.connectors[0]!.status = "error";
    await expect(gw.callTool("A", userA, "crm__list_items", {})).rejects.toMatchObject({ code: "unavailable" });
    expect(await gw.listTools("A", userA)).toEqual([]);
  });

  it("default scope: read tools and drafts on, sending and other writes off", () => {
    expect(defaultScope(TOOLS, ["draft_reply"])).toEqual({
      access: "readwrite",
      tools: ["list_items", "draft_reply"],
      approvalTools: [],
      caps: {},
    });
    expect(defaultScope(TOOLS)).toMatchObject({ access: "read", tools: ["list_items"] });
  });
});

describe("send caps", () => {
  it("stops a bot after its daily send cap; failed sends do not count", async () => {
    await gw.callTool("A", botA, "crm__send_message", { to: ["x@y.example"] });
    await gw.callTool("A", botA, "crm__send_message", { fail: true });
    await gw.callTool("A", botA, "crm__send_message", { to: ["x@y.example"] });
    await expect(gw.callTool("A", botA, "crm__send_message", {})).rejects.toMatchObject({ code: "cap_reached" });
    expect(calls.filter((c) => c.tool === "send_message")).toHaveLength(3);
    expect(store.calls.at(-1)).toMatchObject({ status: "cap_reached", capKey: "send" });
  });

  it("the cap is per principal and per rolling 24 hours", async () => {
    await gw.callTool("A", botA, "crm__send_message", {});
    await gw.callTool("A", botA, "crm__send_message", {});
    // Same connector, a person's scope with its own cap: unaffected by the bot's sends.
    store.scopes.push({
      tenantId: "A",
      connectorId: "ca",
      principal: "user:ua",
      access: "readwrite",
      tools: ["send_message"],
      approvalTools: [],
      caps: { send: 1 },
    });
    await expect(gw.callTool("A", userA, "crm__send_message", {})).resolves.toBeTruthy();
    await expect(gw.callTool("A", userA, "crm__send_message", {})).rejects.toMatchObject({ code: "cap_reached" });
  });

  it("a capped tool with no number set gets the default limit (20 sends a day)", () => {
    const d = decide(
      { connectorId: "c", principal: "p", access: "readwrite", tools: ["send_message"], approvalTools: [], caps: {} },
      TOOLS[2]!,
    );
    expect(d).toEqual({ allow: true, approval: false, cap: { key: "send", limit: 20 } });
  });
});

describe("approvals", () => {
  it("holds an approval-required call, then runs it once with the held arguments when a person approves", async () => {
    const e = await gw.callTool("A", botA, "crm__draft_reply", { id: "m1", body: "Thanks!" }).catch((x) => x);
    expect(e).toMatchObject({ code: "approval_required" });
    expect(calls).toEqual([]);
    const a = await store.getApproval("A", e.approvalId);
    expect(a).toMatchObject({ status: "pending", tool: "draft_reply", principal: "bot:ba" });
    const r = await gw.approve("A", e.approvalId, userA, botA);
    expect(r.content[0]?.text).toBe("A:draft_reply:secret-data-of-A");
    expect(calls).toEqual([{ tenant: "A", tool: "draft_reply", args: { id: "m1", body: "Thanks!" } }]);
    expect((await store.getApproval("A", e.approvalId))?.status).toBe("approved");
    await expect(gw.approve("A", e.approvalId, userA, botA)).rejects.toThrow(/already decided/);
    expect(calls).toHaveLength(1);
  });

  it("a rejected call never runs", async () => {
    const e = await gw.callTool("A", botA, "crm__draft_reply", { id: "m1", body: "x" }).catch((x) => x);
    await gw.reject("A", e.approvalId, userA);
    await expect(gw.approve("A", e.approvalId, userA, botA)).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it("approval re-checks the scope: a tool removed meanwhile is refused", async () => {
    const e = await gw.callTool("A", botA, "crm__draft_reply", { id: "m1", body: "x" }).catch((x) => x);
    store.scopes[2]!.tools = ["list_items"];
    await expect(gw.approve("A", e.approvalId, userA, botA)).rejects.toMatchObject({ code: "denied" });
    expect(calls).toEqual([]);
    expect((await store.getApproval("A", e.approvalId))?.status).toBe("failed");
  });
});

describe("activity log", () => {
  it("records tool, argument summary, result size, who, tenant and outcome for every call", async () => {
    await gw.callTool("A", userA, "crm__list_items", { query: "acme", password: "hunter2", body: "x".repeat(500) });
    await gw.callTool("A", userA, "crm__delete_all", {}).catch(() => {});
    const [ok, denied] = store.calls;
    expect(ok).toMatchObject({ tenantId: "A", tool: "list_items", status: "ok", principal: { key: "user:ua" } });
    expect(ok?.resultBytes).toBe(Buffer.byteLength("A:list_items:secret-data-of-A"));
    expect(ok?.argsSummary).toBe('{"query":"acme","password":"[hidden]","body":"<500 chars>"}');
    expect(denied).toMatchObject({ tool: "delete_all", status: "denied", resultBytes: 0 });
    expect(denied?.reason).toMatch(/allow-list/);
  });

  it("summaries cut long values and hide nested secrets", () => {
    const s = summariseArgs({ a: "y".repeat(200), nested: { apiKey: "k", list: [1, 2, 3, 4, 5, 6, 7] } });
    expect(s).toContain("…");
    expect(s).toContain('"apiKey":"[hidden]"');
    expect(s).toContain('"+2"');
    expect(s).not.toContain('"k"');
  });
});

describe("MCP endpoint (JSON-RPC)", () => {
  const ctx = () => ({ gateway: gw, tenantId: "A", principal: botA });
  it("initialize, tools/list and tools/call", async () => {
    const init = await handleMcpPost(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      ctx(),
    );
    expect(init.body).toMatchObject({ result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } });
    expect((await handleMcpPost({ jsonrpc: "2.0", method: "notifications/initialized" }, ctx())).status).toBe(202);
    const list: any = await handleMcpPost({ jsonrpc: "2.0", id: 2, method: "tools/list" }, ctx());
    expect(list.body.result.tools.map((t: { name: string }) => t.name)).toEqual([
      "crm__list_items",
      "crm__draft_reply",
      "crm__send_message",
    ]);
    expect(list.body.result.tools[0].annotations.readOnlyHint).toBe(true);
    const call: any = await handleMcpPost(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "crm__list_items", arguments: {} } },
      ctx(),
    );
    expect(call.body.result.content[0].text).toBe("A:list_items:secret-data-of-A");
  });

  it("refusals and held calls come back as tool errors; unknown tools as invalid params", async () => {
    const held: any = await handleMcpPost(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "crm__draft_reply", arguments: { id: "1" } } },
      ctx(),
    );
    expect(held.body.result.isError).toBe(true);
    expect(held.body.result._meta["inferazo/status"]).toBe("approval_required");
    const unknown: any = await handleMcpPost(
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "mail__list_items" } },
      { ...ctx(), tenantId: "B" },
    );
    expect(unknown.body.error.code).toBe(-32602);
    const bad: any = await handleMcpPost({ jsonrpc: "2.0", id: 6, method: "resources/list" }, ctx());
    expect(bad.body.error.code).toBe(-32601);
  });
});
