import { loadConfig } from "@inferazo/core";
import { assertOnprem, overview, register } from "@/lib/server/appliance/updates";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  if (loadConfig().mode === "saas") return json({ mode: "saas", managed: true });
  return json({ mode: "onprem", managed: false, ...(await overview(ctx)) });
});

/** Upload a signed bundle (*.izu.json, under 1 MB): verified and listed, never installed by this call. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  assertOnprem();
  const raw = await req.text();
  if (!raw || raw.length > 1_000_000) throw new HttpError(400, "Upload one bundle file (*.izu.json, under 1 MB)");
  const r = await register(ctx, raw, "upload");
  return json(
    { id: r.id, version: r.version, status: r.status, reason: r.status === "refused" ? r.notes : null },
    r.status === "refused" ? 422 : 201,
  );
});
