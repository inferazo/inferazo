import type { Gateway } from "./gateway";
import { GatewayError, type Principal } from "./types";

/**
 * The gateway's MCP endpoint, Streamable HTTP in stateless JSON mode: each POST carries one JSON-RPC
 * message and gets one JSON answer (notifications get 202). No sessions are kept, so every request is
 * authenticated and scoped on its own. Implements initialize, ping, tools/list and tools/call.
 */
export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

interface RpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface McpContext {
  gateway: Gateway;
  tenantId: string;
  principal: Principal;
  serverName?: string;
}

export interface McpHttpResult {
  status: number;
  body?: unknown;
}

const rpcError = (id: RpcRequest["id"], code: number, message: string) => ({
  jsonrpc: "2.0",
  id: id ?? null,
  error: { code, message },
});

async function one(msg: RpcRequest, ctx: McpContext): Promise<unknown | undefined> {
  if (msg?.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return rpcError(msg?.id ?? null, -32600, "Invalid request");
  }
  const isNotification = msg.id === undefined;
  if (isNotification) return undefined;
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
  switch (msg.method) {
    case "initialize": {
      const asked = String(msg.params?.protocolVersion ?? "");
      return ok({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: ctx.serverName ?? "inferazo-gateway", version: "0.3.0" },
        instructions:
          "Tools from this office's connectors. Names are <connector>__<tool>. Calls that send, create or delete may wait for a person to approve them; every call is recorded in the activity log.",
      });
    }
    case "ping":
      return ok({});
    case "tools/list": {
      const tools = await ctx.gateway.listTools(ctx.tenantId, ctx.principal);
      return ok({
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: { readOnlyHint: t.access === "read", title: `${t.connectorName}: ${t.tool}` },
        })),
      });
    }
    case "tools/call": {
      const name = msg.params?.name;
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      if (typeof name !== "string") return rpcError(msg.id, -32602, "params.name is required");
      if (typeof args !== "object" || Array.isArray(args))
        return rpcError(msg.id, -32602, "arguments must be an object");
      try {
        return ok(await ctx.gateway.callTool(ctx.tenantId, ctx.principal, name, args));
      } catch (e) {
        if (e instanceof GatewayError) {
          if (e.code === "not_found") return rpcError(msg.id, -32602, e.message);
          return ok({
            content: [{ type: "text", text: e.message }],
            isError: true,
            _meta: { "inferazo/status": e.code, ...(e.approvalId ? { "inferazo/approvalId": e.approvalId } : {}) },
          });
        }
        throw e;
      }
    }
    default:
      return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

export async function handleMcpPost(body: unknown, ctx: McpContext): Promise<McpHttpResult> {
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => one(m as RpcRequest, ctx)))).filter((x) => x !== undefined);
    return out.length ? { status: 200, body: out } : { status: 202 };
  }
  const r = await one(body as RpcRequest, ctx);
  return r === undefined ? { status: 202 } : { status: 200, body: r };
}
