import { withTenant } from "@inferazo/db";
import { dropBot } from "@/lib/server/bots";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json, notFound } from "@/lib/server/http";
import { uninstall } from "@/lib/server/library-catalog";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/** Uninstall: remove the bots, skills and routines the install added. Admins only. */
export const DELETE = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound();
  const out = await withTenant(db(), ctx.tenantId, (tx) => uninstall(tx, ctx, id));
  for (const b of out.botIds) await dropBot(ctx.tenantId, b);
  return json({ ok: true });
});
