/**
 * The bots' view of the M3 MCP gateway (packages/gateway). Tools are the tenant's connectors' tools,
 * named "<connector handle>.<tool>"; every call goes through Gateway.callTool as the bot's own
 * principal ("bot:<id>"), so the gateway's scope, daily caps and its own activity log apply on top of
 * the bot's rules (scopes, approvals, send cap) checked in the broker.
 *
 * Bots made on the Bots page are mirrored into the gateway as principals with a scope per connector
 * they may reach (syncBotPrincipal). Their approvals are decided in the Bots flow, so the mirrored
 * scope holds no approval tools of its own; its "send" cap repeats the bot's send cap as a backstop.
 */
import { createHash, randomBytes } from "node:crypto";
import { type Db, gatewayPrincipals, gatewayScopes, withTenant } from "@inferazo/db";
import type {
  ConnectorOpener,
  ConnectorRecord,
  Gateway,
  GatewayStore,
  ToolDef as GwTool,
  Principal,
} from "@inferazo/gateway";
import { GatewayError } from "@inferazo/gateway";
import { and, eq, like, notInArray } from "drizzle-orm";
import type { GatewayCallContext, GatewayResult, McpGateway } from "./gateway";
import type { Effect, ToolDef } from "./types";

/** What a connector tool does, in the bots' terms. Anything unclear counts as a write. */
export function effectOf(t: Pick<GwTool, "name" | "access" | "cap">): Effect {
  if (t.access === "read") return "read";
  const n = t.name.toLowerCase();
  if (t.cap === "send" || /(^|_)(send|reply|forward)(_|$)/.test(n)) return "send";
  if (/(^|_)(delete|remove|trash|purge)(_|$)/.test(n)) return "delete";
  if (/(^|_)(buy|purchase|pay|order)(_|$)/.test(n)) return "buy";
  if (/(^|_)(submit|file|publish)(_|$)/.test(n)) return "submit";
  return "write";
}

export interface ConnectorGatewayDeps {
  gateway: Gateway;
  store: GatewayStore;
  /** Tools a connector offers (createOpener's instance listTools, or the static list for built-ins). */
  toolsOf: (r: ConnectorRecord) => Promise<GwTool[]>;
  /** Bot display name for the gateway's activity log. */
  botName?: (tenantId: string, botId: string) => Promise<string>;
}

export class ConnectorGateway implements McpGateway {
  constructor(private readonly d: ConnectorGatewayDeps) {}

  async listTools(tenantId: string): Promise<ToolDef[]> {
    const out: ToolDef[] = [];
    for (const c of await this.d.store.listConnectors(tenantId)) {
      if (c.tenantId !== tenantId || c.status !== "ready") continue;
      let tools: GwTool[];
      try {
        tools = await this.d.toolsOf(c);
      } catch {
        continue;
      }
      for (const t of tools) {
        out.push({
          name: `${c.handle}.${t.name}`,
          connector: c.handle,
          description: `${c.name}: ${t.description}`,
          inputSchema: t.inputSchema,
          effect: effectOf(t),
        });
      }
    }
    return out;
  }

  async callTool(ctx: GatewayCallContext, name: string, args: Record<string, unknown>): Promise<GatewayResult> {
    const i = name.indexOf(".");
    if (i <= 0) return { content: `Unknown tool ${name}`, isError: true };
    const principal: Principal = {
      key: `bot:${ctx.botId}`,
      kind: "bot",
      id: ctx.botId,
      label: (await this.d.botName?.(ctx.tenantId, ctx.botId)) ?? "bot",
    };
    try {
      const r = await this.d.gateway.callTool(
        ctx.tenantId,
        principal,
        `${name.slice(0, i)}__${name.slice(i + 1)}`,
        args,
        ctx.hidden?.length ? { hidden: ctx.hidden } : {},
      );
      return { content: r.content.map((c) => c.text).join("\n"), isError: r.isError };
    } catch (e) {
      if (e instanceof GatewayError) return { content: `Refused by the gateway: ${e.message}`, isError: true };
      throw e;
    }
  }
}

/** The tool lists the mirrored scopes need: per connector handle, its tools. */
export type ConnectorTools = { connectorId: string; handle: string; tools: GwTool[] }[];

/**
 * Mirror one bot into the gateway: a principal row (no usable token; the worker calls the gateway
 * in-process) and one scope per connector the bot may reach. Connectors the bot no longer reaches
 * lose their mirrored scope. Call inside the tenant's transaction scope (withTenant).
 */
export async function syncBotPrincipal(
  db: Db,
  tenantId: string,
  bot: {
    id: string;
    name: string;
    scopes: Record<string, "read" | "read_write">;
    sendCapPerDay: number;
    enabled: boolean;
  },
  catalog: ConnectorTools,
  userId: string | null,
) {
  await withTenant(db, tenantId, async (tx) => {
    const unusable = createHash("sha256").update(randomBytes(32)).digest("hex");
    await tx
      .insert(gatewayPrincipals)
      .values({
        id: bot.id,
        tenantId,
        kind: "bot",
        name: bot.name,
        tokenHash: unusable,
        tokenHint: "managed by Bots",
        createdBy: userId,
      })
      .onConflictDoUpdate({
        target: [gatewayPrincipals.tenantId, gatewayPrincipals.id],
        set: { name: bot.name, revokedAt: bot.enabled ? null : new Date() },
      });
    const keep: string[] = [];
    for (const c of catalog) {
      const level = bot.scopes[c.handle];
      if (!level) continue;
      keep.push(c.connectorId);
      const tools = c.tools.filter((t) => level === "read_write" || t.access === "read").map((t) => t.name);
      const values = {
        access: level === "read_write" ? "readwrite" : "read",
        tools,
        approvalTools: [] as string[],
        caps: { send: bot.sendCapPerDay },
      };
      await tx
        .insert(gatewayScopes)
        .values({
          id: crypto.randomUUID(),
          tenantId,
          connectorId: c.connectorId,
          principal: `bot:${bot.id}`,
          ...values,
        })
        .onConflictDoUpdate({
          target: [gatewayScopes.tenantId, gatewayScopes.connectorId, gatewayScopes.principal],
          set: { ...values, updatedAt: new Date() },
        });
    }
    await tx
      .delete(gatewayScopes)
      .where(
        and(
          eq(gatewayScopes.tenantId, tenantId),
          eq(gatewayScopes.principal, `bot:${bot.id}`),
          keep.length ? notInArray(gatewayScopes.connectorId, keep) : like(gatewayScopes.principal, "%"),
        ),
      );
  });
}

/** A deleted bot: its gateway principal is revoked and its scopes removed. */
export async function dropBotPrincipal(db: Db, tenantId: string, botId: string) {
  await withTenant(db, tenantId, async (tx) => {
    await tx
      .delete(gatewayScopes)
      .where(and(eq(gatewayScopes.tenantId, tenantId), eq(gatewayScopes.principal, `bot:${botId}`)));
    await tx
      .update(gatewayPrincipals)
      .set({ revokedAt: new Date() })
      .where(and(eq(gatewayPrincipals.tenantId, tenantId), eq(gatewayPrincipals.id, botId)));
  });
}

export type { ConnectorOpener };
