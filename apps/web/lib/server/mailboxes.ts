import { connectors, withTenant } from "@inferazo/db";
import { builtinKind, GatewayError } from "@inferazo/gateway";
import { eq } from "drizzle-orm";
import type { TenantContext } from "./context";
import { gw, userPrincipal } from "./gateway";
import { HttpError } from "./http";
import { db } from "./services";

/**
 * Connected mailboxes and calendars as the signed-in person sees them (Mail and Calendar views, Contacts imports and
 * timelines). Everything goes through the MCP gateway as that person, so only connectors an admin gave them are
 * reached, with the tools their scope allows, and every read is in the activity log under the connector.
 */
export interface Reachable {
  id: string;
  handle: string;
  name: string;
  kind: string;
}

/** The ready connectors of a family on which this person may call `tool`. */
export async function reachable(ctx: TenantContext, family: "mail" | "calendar", tool: string): Promise<Reachable[]> {
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx.select().from(connectors).where(eq(connectors.tenantId, ctx.tenantId)),
  );
  const mine = rows.filter((r) => r.status === "ready" && builtinKind(r.kind)?.family === family);
  if (!mine.length) return [];
  const tools = await gw().gateway.listTools(ctx.tenantId, userPrincipal(ctx));
  return mine
    .filter((r) => tools.some((t) => t.connectorId === r.id && t.tool === tool))
    .map((r) => ({ id: r.id, handle: r.handle, name: r.name, kind: r.kind }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Call one connector tool as this person and read its JSON answer; gateway refusals become their own statuses. */
export async function callConnector<T = any>(
  ctx: TenantContext,
  handle: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<T> {
  try {
    const r = await gw().gateway.callTool(ctx.tenantId, userPrincipal(ctx), `${handle}__${tool}`, args);
    const text = r.content[0]?.text ?? "";
    if (r.isError) throw new HttpError(502, text.slice(0, 300) || "The connector did not answer", "connector_error");
    return JSON.parse(text) as T;
  } catch (e) {
    if (e instanceof GatewayError) {
      const status =
        e.code === "denied" ? 403 : e.code === "cap_reached" ? 429 : e.code === "approval_required" ? 202 : 503;
      throw new HttpError(status, e.message, e.code);
    }
    if (e instanceof SyntaxError) throw new HttpError(502, "The connector answered with something unreadable");
    throw e;
  }
}
