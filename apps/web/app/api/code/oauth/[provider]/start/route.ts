import { loadConfig } from "@inferazo/core";
import { authorizeUrl, type Forge, newNonce, oauthClient, signState } from "@/lib/server/codespace/forge";
import { assertWorkspace } from "@/lib/server/codespace/service";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/**
 * Sign in with GitHub (the operator's GitHub App) or GitLab to connect a repository. ?name=<project name>; in the
 * Inferazo Cloud also ?ack=1 (the person read the trial notice). The state is signed and bound to this browser by a
 * nonce cookie; it says which tenant and person it is for.
 */
export const GET = handle(async (req, { params }: { params: Promise<{ provider: string }> }) => {
  const ctx = await requireTenant(req);
  assertWorkspace();
  const provider = (await params).provider as Forge;
  if (provider !== "github" && provider !== "gitlab") throw new HttpError(404, "Not found");
  const client = oauthClient(provider);
  if (!client) throw new HttpError(404, `${provider} sign-in is not set up on this server`);
  const cfg = loadConfig();
  const q = new URL(req.url).searchParams;
  if (cfg.mode === "saas" && q.get("ack") !== "1")
    throw new HttpError(400, "Read and accept the notice about your code first", "notice_required");
  const nonce = newNonce();
  const state = signState(
    {
      t: ctx.tenantId,
      u: ctx.userId,
      f: provider,
      n: nonce,
      e: Date.now() + 10 * 60_000,
      name: (q.get("name") ?? "").slice(0, 80),
    },
    cfg.appSecret,
  );
  const redirect = `${cfg.appUrl.replace(/\/+$/, "")}/api/code/oauth/${provider}/callback`;
  const secure = cfg.appUrl.startsWith("https:") ? "; Secure" : "";
  return new Response(null, {
    status: 302,
    headers: {
      location: authorizeUrl(provider, client.id, redirect, state),
      "set-cookie": `iz_code_oauth=${nonce}; Path=/api/code/oauth; HttpOnly; SameSite=Lax; Max-Age=600${secure}`,
      "cache-control": "no-store",
    },
  });
});
