import { audit } from "@/lib/server/admin";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { testProvider } from "@/lib/server/sso";

export const dynamic = "force-dynamic";

/** "Test sign-in": checks the saved provider without signing anyone in (see testProvider). */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const steps = await testProvider(ctx.tenantId);
  const ok = steps.every((s) => s.ok);
  await audit(ctx, "admin.sso_test", "tenant", ctx.tenantId, {
    ok,
    failed: steps.filter((s) => !s.ok).map((s) => s.step),
  });
  return json({ ok, steps });
});
