import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle, json } from "@/lib/server/http";
import { listProviders, testProvider } from "@/lib/server/search-providers";
import { providerAudit } from "../../audit";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
type P = { params: Promise<{ kind: string }> };

/** Test button: one small search with the saved key. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const { kind } = await params;
  if (!(await listProviders(ctx.tenantId)).some((p) => p.kind === kind)) throw new HttpError(404, "Not found");
  const r = await testProvider(ctx.tenantId, kind);
  await providerAudit(ctx, "search.provider_test", { provider: kind, ok: r.ok, search_calls: { [kind]: 1 } });
  return json(r);
});
