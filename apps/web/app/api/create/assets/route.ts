import { requireTenant } from "@/lib/server/context";
import { listAssets, uploadAsset } from "@/lib/server/create/service";
import { HttpError, handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => json({ assets: await listAssets(await requireTenant(req)) }));

/** Multipart "file": a picture, logo, short video or sound (up to 45 MB; bigger ones use /api/uploads kind "create"). */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const fd = await req.formData().catch(() => {
    throw new HttpError(400, "Bad form");
  });
  return json(await uploadAsset(ctx, fd.get("file")), 201);
});
