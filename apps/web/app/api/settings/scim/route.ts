import { scimUsers, withTenant } from "@inferazo/db";
import { count, eq } from "drizzle-orm";
import { audit } from "@/lib/server/admin";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { issueScimToken, revokeScimTokens, scimBase, scimTokenInfo } from "@/lib/server/scim";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

async function view(tenantId: string) {
  const [n] = await withTenant(db(), tenantId, (tx) =>
    tx.select({ n: count() }).from(scimUsers).where(eq(scimUsers.tenantId, tenantId)),
  );
  return { baseUrl: scimBase(), token: await scimTokenInfo(tenantId), provisionedUsers: n?.n ?? 0 };
}

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  return json(await view(ctx.tenantId));
});

/** Make a new SCIM token (the old one stops working). The token is in this answer only. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const { token, hint } = await issueScimToken(ctx.tenantId, ctx.userId);
  await audit(ctx, "admin.scim_token_create", "tenant", ctx.tenantId, { token: hint });
  return json({ ...(await view(ctx.tenantId)), newToken: token });
});

export const DELETE = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  await revokeScimTokens(ctx.tenantId);
  await audit(ctx, "admin.scim_token_revoke", "tenant", ctx.tenantId, {});
  return json(await view(ctx.tenantId));
});
