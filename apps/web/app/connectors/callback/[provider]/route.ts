import { loadConfig } from "@inferazo/core";
import { isOAuthProvider } from "@inferazo/gateway";
import { requireTenant } from "@/lib/server/context";
import { finishOAuth } from "@/lib/server/gateway";
import { HttpError } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ provider: string }> };

/**
 * The redirect URL pasted into the office's own Google, Microsoft, HubSpot or Salesforce app:
 *   <APP_URL>/connectors/callback/google | microsoft | hubspot | salesforce
 * and where hand-added MCP servers' own sign-ins return: /connectors/callback/mcp
 * The admin who started the sign-in must still be signed in; the state is looked up in their tenant only.
 */
export async function GET(req: Request, { params }: P) {
  const base = loadConfig().appUrl.replace(/\/+$/, "");
  const { provider } = await params;
  try {
    if (!isOAuthProvider(provider) && provider !== "mcp") throw new HttpError(404, "Unknown provider");
    const ctx = await requireTenant(req, ["owner", "admin"]);
    const id = await finishOAuth(ctx, provider, new URL(req.url).searchParams);
    return Response.redirect(`${base}/connectors/${encodeURIComponent(id)}?signedIn=1`, 303);
  } catch (e) {
    const msg = e instanceof HttpError ? e.message : "The sign-in could not be finished";
    if (e instanceof HttpError && e.status === 401) return Response.redirect(`${base}/sign-in`, 303);
    return Response.redirect(`${base}/connectors?error=${encodeURIComponent(msg)}`, 303);
  }
}
