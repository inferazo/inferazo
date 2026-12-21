import { buildExport, exportResponse } from "@/lib/server/billing/account";
import { requireTenant } from "@/lib/server/context";
import { handle, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
export const maxDuration = 600;

/**
 * Export the whole workspace as a zip (owner or admin; works when read-only and on an install). Body {passphrase?}:
 * with one, the Vault's values are included, encrypted to it.
 */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ passphrase?: string }>(req).catch(() => ({}) as { passphrase?: string });
  return exportResponse(await buildExport(ctx, { passphrase: b.passphrase ?? null }), ctx.tenantName);
});
