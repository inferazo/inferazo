import { getAuth } from "@inferazo/auth";
import { loadConfig } from "@inferazo/core";
import { logActivity, tenantSettings, withTenant } from "@inferazo/db";
import { getSession } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";
import { newTenantSettings } from "@/lib/server/tenants";

export const dynamic = "force-dynamic";

/** Create the signed-in user's workspace (tenant). SaaS: starts the trial (TRIAL_DAYS; 0 = none: read-only until a plan is chosen). */
export const POST = handle(async (req) => {
  const s = await getSession(req.headers);
  if (!s) throw new HttpError(401, "Sign in first");
  const body = await readJson<{ name?: string }>(req);
  const name = (body.name ?? "").trim().slice(0, 80);
  if (name.length < 2) throw new HttpError(400, "Give the workspace a name");
  const slug = `${
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40) || "ws"
  }-${crypto.randomUUID().slice(0, 8)}`;
  const auth = getAuth();
  let org: { id: string; name: string } | null;
  try {
    org = await auth.api.createOrganization({ headers: req.headers, body: { name, slug } });
  } catch (e) {
    throw new HttpError(403, (e as Error).message || "You cannot create a workspace here");
  }
  if (!org) throw new HttpError(500, "Could not create the workspace");
  const tenantId = org.id;
  await withTenant(db(), tenantId, async (tx) => {
    await tx.insert(tenantSettings).values(newTenantSettings(tenantId));
    await logActivity(tx, {
      tenantId,
      actorId: s.user.id,
      actorEmail: s.user.email,
      action: "tenant.create",
      targetType: "tenant",
      targetId: tenantId,
      detail: { name, mode: loadConfig().mode },
    });
  });
  await auth.api.setActiveOrganization({ headers: req.headers, body: { organizationId: tenantId } });
  return json({ tenant: { id: tenantId, name } }, 201);
});
