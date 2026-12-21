import { loadConfig } from "@inferazo/core";
import { exchangeCode, type Forge, verifyState } from "@/lib/server/codespace/forge";
import { connectRepo } from "@/lib/server/codespace/service";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/**
 * The provider sends the person back here. The state must be ours, unexpired, for this browser (nonce cookie), this
 * tenant and this person. The code is exchanged for a token, which is sealed on a new "connecting" project; the
 * page then asks which repository to use. The token is never put in a URL, a log or a response.
 */
export const GET = handle(async (req, { params }: { params: Promise<{ provider: string }> }) => {
  const ctx = await requireTenant(req);
  const provider = (await params).provider as Forge;
  const cfg = loadConfig();
  const q = new URL(req.url).searchParams;
  const s = verifyState(q.get("state") ?? "", cfg.appSecret);
  const cookie = /(?:^|;\s*)iz_code_oauth=([A-Za-z0-9_-]+)/.exec(req.headers.get("cookie") ?? "")?.[1];
  if (!s || s.f !== provider || s.t !== ctx.tenantId || s.u !== ctx.userId || !cookie || cookie !== s.n)
    throw new HttpError(400, "This sign-in link is not valid or has expired. Start again from Ask → Code.");
  const code = q.get("code");
  if (!code) throw new HttpError(400, q.get("error_description") ?? "The provider did not sign you in");
  const redirect = `${cfg.appUrl.replace(/\/+$/, "")}/api/code/oauth/${provider}/callback`;
  const token = await exchangeCode(provider, code, redirect).catch((e) => {
    throw new HttpError(502, (e as Error).message);
  });
  const out = await connectRepo(ctx, { provider, name: s.name }, { oauthToken: token });
  return new Response(null, {
    status: 302,
    headers: {
      location: `/ask/code?project=${out.id}&pick=1`,
      "set-cookie": "iz_code_oauth=; Path=/api/code/oauth; HttpOnly; SameSite=Lax; Max-Age=0",
      "cache-control": "no-store",
    },
  });
});
