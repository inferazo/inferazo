import { handleMcpPost } from "@inferazo/gateway";
import { getSession, requireTenant } from "@/lib/server/context";
import { gw, principalFromToken, userPrincipal } from "@/lib/server/gateway";
import { HttpError, handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/**
 * The gateway's MCP endpoint (Streamable HTTP, stateless JSON). A bot authenticates with its bearer token
 * (Authorization: Bearer izgw.<tenant>.<secret>); a person's browser or desktop client with its session.
 * Either way the tenant comes from the credential, never from the request.
 */
export const POST = handle(async (req) => {
  const auth = req.headers.get("authorization");
  let tenantId: string;
  let principal: Awaited<ReturnType<typeof userPrincipal>>;
  if (auth?.toLowerCase().startsWith("bearer ")) {
    const p = await principalFromToken(auth.slice(7).trim());
    if (!p) {
      return Response.json(
        { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Invalid or revoked token" } },
        { status: 401, headers: { "www-authenticate": 'Bearer realm="inferazo-gateway"' } },
      );
    }
    ({ tenantId, principal } = p);
  } else {
    if (!(await getSession(req.headers))) throw new HttpError(401, "Sign in or send a bot token", "unauthenticated");
    const ctx = await requireTenant(req);
    tenantId = ctx.tenantId;
    principal = userPrincipal(ctx);
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }
  const r = await handleMcpPost(body, { gateway: gw().gateway, tenantId, principal });
  if (r.status === 202) return new Response(null, { status: 202 });
  return json(r.body, r.status);
});

/** Stateless server: no server-initiated stream and no sessions to end. */
export const GET = () => new Response(null, { status: 405, headers: { allow: "POST" } });
export const DELETE = () => new Response(null, { status: 405, headers: { allow: "POST" } });
