import { createDecipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { z } from "zod";
import { type Client, newTenant, signIn } from "./helpers";

/**
 * Settings → Connectors → Add MCP server, over HTTP against a local test MCP server: on-prem an admin adds it
 * with a header key, the test lists its tools, members get its read tools, a bot granted a write tool needs
 * approval by default, and calls land in the activity log. Inferazo Cloud refuses http and private addresses.
 */
const saas = inject("saas");
const onprem = inject("onpremConn");

/** A stand-in browser push service: records each push; the test decrypts it with the "browser's" keys. */
const pushes: Buffer[] = [];
let pushServer: Server;
let pushUrl = "";
const ua = createECDH("prime256v1");
ua.generateKeys();
const uaAuth = randomBytes(16);
function openPush(body: Buffer): string {
  const salt = body.subarray(0, 16);
  const idlen = body[20] ?? 0;
  const asPublic = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), ua.getPublicKey(), asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", ua.computeSecret(asPublic), uaAuth, info, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const d = createDecipheriv("aes-128-gcm", cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  return plain.subarray(0, plain.length - 1).toString();
}

let server: Server;
let url = "";
const seen: string[] = [];

beforeAll(async () => {
  server = createServer(async (req, res) => {
    if (req.headers["x-api-key"] !== "k-it") {
      res.writeHead(401).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const s = new McpServer({ name: "it-notes", version: "1.0.0" });
    s.registerTool("list_notes", { description: "List notes", inputSchema: {} }, async () => ({
      content: [{ type: "text", text: "n1" }],
    }));
    s.registerTool("add_note", { description: "Add a note", inputSchema: { text: z.string() } }, async ({ text }) => {
      seen.push(text);
      return { content: [{ type: "text", text: `added ${text}` }] };
    });
    const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await s.connect(t);
    await t.handleRequest(req, res, chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined);
  });
  pushServer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (String(req.headers.authorization ?? "").startsWith("vapid t=")) pushes.push(Buffer.concat(chunks));
    res.writeHead(201).end();
  });
  await new Promise<void>((r) => pushServer.listen(0, "127.0.0.1", r));
  pushUrl = `http://127.0.0.1:${(pushServer.address() as AddressInfo).port}/push/device-1`;
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});
afterAll(async () => {
  await new Promise<void>((r) => pushServer.close(() => r()));
  await new Promise<void>((r) => server.close(() => r()));
});

describe("onprem: a hand-added MCP server", () => {
  const base = onprem.APP_URL as string;
  const outbox = onprem.MAIL_OUTBOX_DIR as string;
  let A: Client;

  beforeAll(async () => {
    // connectors.test.ts may have made this on-prem workspace's owner already.
    A = await newTenant(base, outbox, "olu@office-c.example", "Office C")
      .then((x) => x.c)
      .catch(() => signIn(base, outbox, "olu@office-c.example"));
  });

  it("adds, lists tools, grants a bot, holds write calls for approval (and the admin's phone is told) and logs them", async () => {
    // The admin's phone turns on notifications (Approvals page).
    await A.json(
      "POST",
      "/api/push",
      {
        endpoint: pushUrl,
        keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: uaAuth.toString("base64url") },
      },
      201,
    );
    expect((await A.json("GET", `/api/push?endpoint=${encodeURIComponent(pushUrl)}`)).thisDevice).toBe(true);
    const created = await A.json(
      "POST",
      "/api/connectors",
      {
        kind: "custom_mcp",
        name: "Notes server",
        config: { transport: "http", url, auth: "header", headerName: "X-Api-Key" },
        secrets: { headerValue: "k-it" },
      },
      201,
    );
    const detail = await A.json("GET", `/api/connectors/${created.id}`);
    expect(detail.connector?.status ?? detail.status).toBe("ready");
    const tools = (detail.tools ?? []).map((t: any) => [t.name, t.access]);
    expect(tools).toEqual([
      ["list_notes", "read"],
      ["add_note", "write"],
    ]);
    // The secret never comes back.
    expect(JSON.stringify(detail)).not.toContain("k-it");

    const bot = await A.json("POST", "/api/gateway/bots", { name: "Notes bot" }, 201);
    await A.json("PUT", `/api/connectors/${created.id}/scopes`, {
      principal: `bot:${bot.id}`,
      access: "readwrite",
      tools: ["list_notes", "add_note"],
      approvalTools: [],
      caps: {},
    });
    const scopes = (await A.json("GET", `/api/connectors/${created.id}`)).scopes ?? [];
    const bs = scopes.find((s: any) => s.principal === `bot:${bot.id}`);
    expect(bs.approvalTools).toEqual(["add_note"]);

    const mcp = new McpClient({ name: "it", version: "1.0.0" });
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/api/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${bot.token}` } },
      }),
    );
    const listed = (await mcp.listTools()).tools.map((t) => t.name);
    expect(listed).toContain(`${created.handle}__list_notes`);
    const r: any = await mcp.callTool({ name: `${created.handle}__list_notes`, arguments: {} });
    expect(r.content[0].text).toBe("n1");
    const held: any = await mcp.callTool({ name: `${created.handle}__add_note`, arguments: { text: "x" } });
    expect(held._meta["inferazo/status"]).toBe("approval_required");
    expect(seen).toEqual([]);
    await mcp.close();
    // Within a few push-loop ticks the phone gets one push that says only how many are waiting.
    for (let i = 0; i < 40 && pushes.length === 0; i++) await new Promise((r) => setTimeout(r, 250));
    expect(pushes.length).toBeGreaterThan(0);
    expect(JSON.parse(openPush(pushes[0] as Buffer))).toEqual({
      title: "Inferazo",
      body: "1 approval waiting",
      url: "/approvals",
    });
    // The Approvals page lists it, and saying no clears it.
    const gwList = (await A.json("GET", "/api/gateway/approvals")).approvals;
    expect(gwList).toHaveLength(1);
    expect((await A.get("/approvals")).status).toBe(200);
    await A.json("POST", `/api/gateway/approvals/${gwList[0].id}`, { decision: "reject" });
    expect((await A.json("GET", "/api/gateway/approvals")).approvals).toHaveLength(0);
    await A.json("DELETE", `/api/push?endpoint=${encodeURIComponent(pushUrl)}`);

    const act = await A.json("GET", "/api/activity?action=connector.");
    expect(JSON.stringify(act)).toContain("add_note");
    await A.json("DELETE", `/api/connectors/${created.id}`);
  });
});

describe("saas: hand-added MCP servers", () => {
  const base = saas.APP_URL as string;
  const outbox = saas.MAIL_OUTBOX_DIR as string;

  it("refuses http, private addresses and commands on Inferazo Cloud", async () => {
    const { c } = await newTenant(base, outbox, "ida@mcp-saas.example", "MCP Saas");
    for (const config of [
      { transport: "http", url },
      { transport: "http", url: "https://10.0.0.5/mcp" },
      { transport: "http", url: "https://localhost/mcp" },
      { transport: "stdio", command: "npx -y something" },
    ]) {
      const r = await c.post("/api/connectors", { kind: "custom_mcp", config });
      expect(r.status).toBe(400);
    }
  });
});
