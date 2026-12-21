import { OAUTH_PROVIDERS } from "@inferazo/gateway";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { listOAuthApps, redirectUri, saveOAuthApp } from "@/lib/server/gateway";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** The office's own OAuth app keys. The secret is write-only: it is never returned. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  return json({
    apps: await listOAuthApps(ctx),
    redirectUris: Object.fromEntries(OAUTH_PROVIDERS.map((p) => [p, redirectUri(p)])),
  });
});

export const PUT = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  await saveOAuthApp(ctx, await readJson(req));
  return json({ ok: true });
});
