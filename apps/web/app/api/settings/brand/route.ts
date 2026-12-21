import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { brandView, getBrand, setBrand } from "@/lib/server/docs";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** The look of files the workspace makes: name, colours, font, logo. Everyone may read it; admins change it. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json({ brand: brandView(await getBrand(ctx.tenantId)) });
});

export const PUT = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  return json({ brand: await setBrand(ctx, await req.json()) });
});
