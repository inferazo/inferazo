import { assertId } from "@/lib/server/bots";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json, notFound } from "@/lib/server/http";
import { removeLimit } from "@/lib/server/spend-limits";

export const dynamic = "force-dynamic";

export const DELETE = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const { id } = await params;
  assertId(id);
  if (!(await removeLimit(ctx, id))) throw notFound();
  return json({ ok: true });
});
