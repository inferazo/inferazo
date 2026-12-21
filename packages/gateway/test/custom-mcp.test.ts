import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { checkCreate, policyFromEnv } from "@inferazo/docker-proxy";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  assertPublicUrl,
  ConnectorOAuth,
  CustomPool,
  checkCustomConfig,
  createOpener,
  customAccess,
  ExternalPool,
  finishCustomOAuth,
  Gateway,
  GatewayError,
  guardedFetch,
  MemoryStore,
  type OAuthState,
  type Principal,
  sandboxCreateBody,
  sealSecrets,
  startCustomOAuth,
} from "../src";

/**
 * Hand-added MCP servers (Settings → Connectors → Add MCP server) against a real local MCP server over
 * Streamable HTTP: its tools are listed through the gateway, write tools wait for approval, a fixed auth header
 * and an OAuth sign-in (discovery, dynamic registration, PKCE) reach it, and Inferazo Cloud's egress rule
 * refuses http and private addresses. The stdio sandbox's container body must pass the Docker socket proxy.
 */
const SAAS = { mode: "saas" as const, env: {} };
const ONPREM = { mode: "onprem" as const, env: {} };

function mcpServer(): McpServer {
  const s = new McpServer({ name: "test-mcp", version: "1.0.0" });
  s.registerTool(
    "list_notes",
    { description: "List notes", inputSchema: {}, annotations: { readOnlyHint: true } },
    async () => ({ content: [{ type: "text", text: "note-1, note-2" }] }),
  );
  s.registerTool("add_note", { description: "Add a note", inputSchema: { text: z.string() } }, async ({ text }) => ({
    content: [{ type: "text", text: `added ${text}` }],
  }));
  return s;
}

let server: Server;
let base = "";
let requireAuth: "none" | "header" | "oauth" = "none";
const issued = new Set<string>();

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString();
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", base);
    // A minimal OAuth authorization server for the MCP server (RFC 9728 + 8414 + 7591, PKCE).
    if (u.pathname.startsWith("/.well-known/oauth-protected-resource"))
      return sendJson(res, 200, { resource: `${base}/mcp`, authorization_servers: [base] });
    if (u.pathname === "/.well-known/oauth-authorization-server")
      return sendJson(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    if (u.pathname === "/register") {
      const meta = JSON.parse(await readBody(req));
      return sendJson(res, 201, { ...meta, client_id: "client-123" });
    }
    if (u.pathname === "/token") {
      const p = new URLSearchParams(await readBody(req));
      if (p.get("code") !== "good-code" || !p.get("code_verifier"))
        return sendJson(res, 400, { error: "invalid_grant" });
      issued.add("tok-abc");
      return sendJson(res, 200, { access_token: "tok-abc", token_type: "Bearer", expires_in: 3600 });
    }
    if (u.pathname !== "/mcp") return sendJson(res, 404, {});
    if (requireAuth === "header" && req.headers["x-api-key"] !== "k-123") return sendJson(res, 401, { error: "no" });
    if (requireAuth === "oauth") {
      const tok = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
      if (!issued.has(tok)) {
        res.writeHead(401, {
          "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
        });
        return res.end();
      }
    }
    const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const s = mcpServer();
    await s.connect(t);
    res.on("close", () => void t.close());
    await t.handleRequest(req, res, req.method === "POST" ? JSON.parse(await readBody(req)) : undefined);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const key = Buffer.alloc(32, 7);
const admin: Principal = { key: "user:admin", kind: "user", id: "admin", label: "admin@x", userId: "admin" };
const bot: Principal = { key: "bot:b1", kind: "bot", id: "b1", label: "Bot" };

function setup(config: Record<string, unknown>, secrets: Record<string, unknown> = {}) {
  const store = new MemoryStore();
  const pool = new CustomPool();
  store.connectors.push({
    id: "c1",
    tenantId: "t1",
    handle: "notes",
    kind: "custom_mcp",
    name: "Notes",
    config,
    secretsEnc: Object.keys(secrets).length ? sealSecrets(key, "t1", "c1", secrets) : null,
    status: "ready",
  });
  const open = createOpener({
    key,
    mode: "onprem",
    getOAuthApp: async () => null,
    saveSecrets: (t, c, s) => store.saveSecrets(t, c, s),
    pool: new ExternalPool(),
    customPool: pool,
  });
  return { store, pool, gw: new Gateway(store, open) };
}

describe("hand-added MCP servers", () => {
  it("tells read from write tools: hints first, then the name, unknown is write", () => {
    expect(customAccess({ name: "do_it", annotations: { readOnlyHint: true } })).toBe("read");
    expect(customAccess({ name: "list_x", annotations: { destructiveHint: true } })).toBe("write");
    expect(customAccess({ name: "searchIssues" })).toBe("read");
    expect(customAccess({ name: "get_user" })).toBe("read");
    expect(customAccess({ name: "create_issue" })).toBe("write");
    expect(customAccess({ name: "getaway" })).toBe("write");
  });

  it("lists the server's tools and runs reads; write tools need approval for a bot", async () => {
    requireAuth = "none";
    const { store, pool, gw } = setup({ transport: "http", url: `${base}/mcp`, auth: "none" });
    store.scopes.push({
      tenantId: "t1",
      connectorId: "c1",
      principal: "bot:b1",
      access: "readwrite",
      tools: ["list_notes", "add_note"],
      approvalTools: ["add_note"],
      caps: {},
    });
    const tools = await gw.listTools("t1", bot);
    expect(tools.map((t) => [t.name, t.access, t.approval])).toEqual([
      ["notes__list_notes", "read", false],
      ["notes__add_note", "write", true],
    ]);
    const r = await gw.callTool("t1", bot, "notes__list_notes", {});
    expect(r.content[0]?.text).toBe("note-1, note-2");
    const held = await gw.callTool("t1", bot, "notes__add_note", { text: "hi" }).catch((e) => e);
    expect(held).toBeInstanceOf(GatewayError);
    expect((held as GatewayError).code).toBe("approval_required");
    const out = await gw.approve("t1", (held as GatewayError).approvalId as string, admin, bot);
    expect(out.content[0]?.text).toBe("added hi");
    expect(store.calls.map((c) => c.status)).toEqual(["ok", "approval_required", "ok"]);
    // Another tenant never sees this connector.
    await expect(gw.callTool("t2", bot, "notes__list_notes", {})).rejects.toThrow(/Unknown tool/);
    await pool.closeAll();
  });

  it("sends the fixed auth header", async () => {
    requireAuth = "header";
    const { store, pool, gw } = setup(
      { transport: "http", url: `${base}/mcp`, auth: "header", headerName: "X-Api-Key" },
      { headerValue: "k-123" },
    );
    store.scopes.push({
      tenantId: "t1",
      connectorId: "c1",
      principal: "users",
      access: "read",
      tools: ["list_notes"],
      approvalTools: [],
      caps: {},
    });
    expect((await gw.callTool("t1", admin, "notes__list_notes", {})).content[0]?.text).toBe("note-1, note-2");
    await pool.closeAll();
    const bad = setup(
      { transport: "http", url: `${base}/mcp`, auth: "header", headerName: "X-Api-Key" },
      { headerValue: "wrong" },
    );
    bad.store.scopes.push({
      tenantId: "t1",
      connectorId: "c1",
      principal: "users",
      access: "read",
      tools: ["list_notes"],
      approvalTools: [],
      caps: {},
    });
    await expect(bad.gw.callTool("t1", admin, "notes__list_notes", {})).rejects.toThrow(/could not be reached/);
    await bad.pool.closeAll();
  });

  it("signs in with OAuth (discovery, registration, PKCE) and then calls with the token", async () => {
    requireAuth = "oauth";
    const cfg = checkCustomConfig({ transport: "http", url: `${base}/mcp`, auth: "oauth" }, ONPREM);
    let saved: OAuthState = {};
    const p = new ConnectorOAuth(
      {},
      "https://app.example/connectors/callback/mcp",
      async (s) => {
        saved = s;
      },
      "state-1",
    );
    const url = await startCustomOAuth(cfg, p, ONPREM);
    expect(url).toContain(`${base}/authorize`);
    expect(new URL(url as string).searchParams.get("state")).toBe("state-1");
    expect(new URL(url as string).searchParams.get("code_challenge_method")).toBe("S256");
    expect(saved.client?.client_id).toBe("client-123");
    expect(saved.verifier).toBeTruthy();
    await finishCustomOAuth(
      cfg,
      new ConnectorOAuth(saved, p.redirectUrl, async (s) => {
        saved = s;
      }),
      "good-code",
      ONPREM,
    );
    expect(saved.tokens?.access_token).toBe("tok-abc");
    const { store, pool, gw } = setup({ transport: "http", url: `${base}/mcp`, auth: "oauth" }, { oauth: saved });
    store.scopes.push({
      tenantId: "t1",
      connectorId: "c1",
      principal: "users",
      access: "read",
      tools: ["list_notes"],
      approvalTools: [],
      caps: {},
    });
    expect((await gw.callTool("t1", admin, "notes__list_notes", {})).content[0]?.text).toBe("note-1, note-2");
    await pool.closeAll();
    requireAuth = "none";
  });

  it("Inferazo Cloud: https and public hosts only, checked when saved and at connect time", async () => {
    expect(() => checkCustomConfig({ transport: "http", url: "http://mcp.example.com/mcp" }, SAAS)).toThrow(/https/);
    expect(() => checkCustomConfig({ transport: "http", url: "https://127.0.0.1/mcp" }, SAAS)).toThrow(/private/);
    expect(() => checkCustomConfig({ transport: "http", url: "https://10.1.2.3/mcp" }, SAAS)).toThrow(/private/);
    expect(() => checkCustomConfig({ transport: "http", url: "https://[::1]/mcp" }, SAAS)).toThrow(/private/);
    expect(() => checkCustomConfig({ transport: "http", url: "https://localhost/mcp" }, SAAS)).toThrow(/local/);
    expect(() => checkCustomConfig({ transport: "http", url: "https://u:p@mcp.example.com/" }, SAAS)).toThrow(
      /credentials/,
    );
    expect(() => checkCustomConfig({ transport: "stdio", command: "npx x" }, SAAS)).toThrow(/own server/);
    expect(checkCustomConfig({ transport: "http", url: "https://mcp.example.com/mcp" }, SAAS).url).toBe(
      "https://mcp.example.com/mcp",
    );
    expect(() =>
      checkCustomConfig({ transport: "http", url: "https://x.example/", auth: "header", headerName: "Host" }, SAAS),
    ).toThrow(/header/);
    // localtest.me resolves to 127.0.0.1: refused by the resolve check and by the connection's own resolver.
    await expect(assertPublicUrl(new URL("https://localtest.me/mcp"), SAAS)).rejects.toThrow(/private/);
    await expect(guardedFetch(SAAS)("https://localtest.me:9/mcp")).rejects.toThrow();
    await expect(guardedFetch(SAAS)(`${base}/mcp`)).rejects.toThrow(/https/);
    // On-prem the office network is allowed.
    expect(checkCustomConfig({ transport: "http", url: `${base}/mcp` }, ONPREM).url).toBe(`${base}/mcp`);
  });

  it("stdio sandbox: the container body passes the Docker socket proxy's checks and mounts nothing from the host", () => {
    const cfg = checkCustomConfig({ transport: "stdio", command: "npx -y @scope/server --flag" }, ONPREM);
    expect(cfg.command).toEqual(["npx", "-y", "@scope/server", "--flag"]);
    const body = sandboxCreateBody({
      tenantId: "t1",
      connectorId: "c1",
      command: cfg.command ?? [],
      network: "none",
      env: { API_KEY: "s" },
      defaultImage: "inferazo/mcp-sandbox:latest",
    });
    const policy = policyFromEnv({
      DOCKER_PROXY_IMAGES: "inferazo/mcp-sandbox:latest",
      DOCKER_PROXY_ROLES: "bot-sandbox,mcp-server",
    });
    expect(() => checkCreate(body, policy)).not.toThrow();
    const h = body.HostConfig as Record<string, unknown>;
    expect(h.Binds).toBeUndefined();
    expect((h.Mounts as { Type: string }[]).every((m) => m.Type === "tmpfs")).toBe(true);
    // An image the operator did not allow-list is refused by the proxy.
    expect(() => checkCreate({ ...body, Image: "evil/image:1" }, policy)).toThrow(/not allowed/);
    expect(() =>
      sandboxCreateBody({ tenantId: "t", connectorId: "c", command: ["x"], network: "none", env: { "bad name": "1" } }),
    ).toThrow(/Bad variable/);
  });
});
