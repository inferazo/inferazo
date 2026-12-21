import { loadConfig } from "@inferazo/core";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import {
  listProviders,
  PROVIDERS,
  reorderProviders,
  saveProvider,
  syncProviderEgress,
} from "@/lib/server/search-providers";
import { providerAudit } from "./audit";

export const dynamic = "force-dynamic";

/** Settings → Web search: the services that can be added, and this workspace's (never the keys). Admins only. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  return json({
    mode: loadConfig().mode,
    catalog: PROVIDERS.map((p) => ({
      kind: p.kind,
      name: p.name,
      hosts: p.hosts,
      givesContent: p.givesContent,
      docs: p.docs,
    })),
    providers: await listProviders(ctx.tenantId),
  });
});

/**
 * Add or change one: {kind, key?, enabled?, acknowledged?}. On-prem a provider can only be switched on together with,
 * or after, the admin's acknowledgement that search queries go to that company.
 */
export const PUT = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const b = await readJson<{ kind?: string; key?: unknown; enabled?: unknown; acknowledged?: unknown }>(req);
  const kind = String(b.kind ?? "");
  if (!PROVIDERS.some((p) => p.kind === kind)) throw new HttpError(400, "Unknown search service");
  const key = typeof b.key === "string" ? b.key.trim() : undefined;
  if (key !== undefined && (key.length < 8 || key.length > 400 || /\s/.test(key)))
    throw new HttpError(400, "That doesn't look like an API key");
  const enabled = typeof b.enabled === "boolean" ? b.enabled : undefined;
  const acknowledged = typeof b.acknowledged === "boolean" ? b.acknowledged : undefined;
  const existing = (await listProviders(ctx.tenantId)).find((p) => p.kind === kind);
  if (!existing && !key) throw new HttpError(400, "Paste the service's API key");
  if (loadConfig().mode === "onprem" && enabled && !(acknowledged ?? existing?.acknowledged))
    throw new HttpError(
      400,
      "Confirm first that search queries (never documents) are sent to this company",
      "provider_ack_needed",
    );
  await saveProvider(ctx.tenantId, kind, { key, enabled, acknowledged });
  await providerAudit(ctx, existing ? "search.provider_change" : "search.provider_add", {
    provider: kind,
    ...(enabled !== undefined ? { enabled } : {}),
    ...(acknowledged !== undefined ? { acknowledged } : {}),
    keyChanged: !!key,
  });
  await syncProviderEgress(true).catch(() => {});
  return json({ providers: await listProviders(ctx.tenantId) });
});

/** New order: {order: [kind, ...]} (first working one wins). */
export const PATCH = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const b = await readJson<{ order?: unknown }>(req);
  if (!Array.isArray(b.order) || b.order.some((k) => typeof k !== "string")) throw new HttpError(400, "Give the order");
  const have = new Set((await listProviders(ctx.tenantId)).map((p) => p.kind));
  const order = (b.order as string[]).filter((k) => have.has(k));
  await reorderProviders(ctx.tenantId, order);
  await providerAudit(ctx, "search.provider_order", { order: order.join(", ") });
  return json({ providers: await listProviders(ctx.tenantId) });
});
