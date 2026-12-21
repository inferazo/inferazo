import { loadConfig } from "@inferazo/core";
import { connectors, gatewayScopes, withTenant } from "@inferazo/db";
import { BUILTIN_KINDS, kindAllowed, loadCatalog } from "@inferazo/gateway";
import { asc, eq } from "drizzle-orm";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import {
  createConnector,
  listApprovals,
  listOAuthApps,
  type NewConnector,
  publicConnector,
} from "@/lib/server/gateway";
import { handle, json, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const mode = loadConfig().mode;
  const [rows, scopes] = await withTenant(db(), ctx.tenantId, async (tx) => [
    await tx.select().from(connectors).where(eq(connectors.tenantId, ctx.tenantId)).orderBy(asc(connectors.createdAt)),
    await tx.select().from(gatewayScopes).where(eq(gatewayScopes.tenantId, ctx.tenantId)),
  ]);
  const extAllowed = kindAllowed("external", mode);
  return json({
    mode,
    connectors: rows.map((r) => ({
      ...publicConnector(r),
      scopes: scopes
        .filter((s) => s.connectorId === r.id)
        .map((s) => ({
          principal: s.principal,
          access: s.access,
          tools: s.tools,
          approvalTools: s.approvalTools,
          caps: s.caps,
        })),
    })),
    kinds: Object.values(BUILTIN_KINDS).map((k) => {
      const a = kindAllowed(k.kind, mode);
      return {
        kind: k.kind,
        label: k.label,
        family: k.family,
        auth: k.auth,
        provider: k.provider ?? null,
        tools: k.tools.map((t) => ({ name: t.name, access: t.access, cap: t.cap ?? null, description: t.description })),
        fields: k.fields ?? [],
        tokenField: k.tokenField ?? null,
        writeSwitch: k.writeSwitch === true,
        setup: k.setup ?? null,
        allowed: a.ok,
        reason: a.ok ? null : a.reason,
      };
    }),
    catalog: loadCatalog().map((e) => ({
      id: e.id,
      name: e.name,
      repo: e.repo,
      licence: e.licence,
      stars: e.stars,
      lastPush: e.lastPush,
      tested: e.tested,
      env: e.env,
      keysFrom: e.keysFrom,
      allowed: extAllowed.ok,
      reason: extAllowed.ok ? null : extAllowed.reason,
    })),
    apps: await listOAuthApps(ctx),
    pendingApprovals: (await listApprovals(ctx)).length,
  });
});

export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const r = await createConnector(ctx, await readJson<NewConnector>(req));
  return json(r, 201);
});
