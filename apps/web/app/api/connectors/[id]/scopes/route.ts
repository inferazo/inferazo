import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { deleteScope, getConnectorRow, type ScopeInput, upsertScope } from "@/lib/server/gateway";
import { HttpError, handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** Sets what one principal ("users", "user:<id>" or "bot:<id>") may do on this connector. */
export const PUT = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const r = await getConnectorRow(ctx, (await params).id);
  const b = await readJson<ScopeInput & { principal?: string }>(req);
  if (typeof b.principal !== "string") throw new HttpError(400, "principal is required");
  await upsertScope(ctx, r.id, b.principal, b);
  return json({ ok: true });
});

export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const r = await getConnectorRow(ctx, (await params).id);
  const principal = new URL(req.url).searchParams.get("principal");
  if (!principal) throw new HttpError(400, "principal is required");
  await deleteScope(ctx, r.id, principal);
  return json({ ok: true });
});
