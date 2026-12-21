import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle, json } from "@/lib/server/http";
import { listProviders, removeProvider, syncProviderEgress } from "@/lib/server/search-providers";
import { providerAudit } from "../audit";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ kind: string }> };

/** Remove a service and its key. */
export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const { kind } = await params;
  if (!(await removeProvider(ctx.tenantId, kind))) throw new HttpError(404, "Not found");
  await providerAudit(ctx, "search.provider_remove", { provider: kind });
  await syncProviderEgress(true).catch(() => {});
  return json({ providers: await listProviders(ctx.tenantId) });
});
