import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { API_SCOPES, createApiKey, listApiKeys } from "@/lib/server/public-api";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  return json({ keys: await listApiKeys(ctx), scopes: API_SCOPES });
});

/** Makes a key. The key itself is in this answer only; the server keeps its hash. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  return json(await createApiKey(ctx, await readJson(req)), 201);
});
