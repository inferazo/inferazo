import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle, json } from "@/lib/server/http";
import { cloneVoice } from "@/lib/server/voice";

export const dynamic = "force-dynamic";

/** Multipart: name, speaker, consent=yes, sample (audio). Admins only. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const fd = await req.formData().catch(() => {
    throw new HttpError(400, "Send a form with the sample");
  });
  return json(await cloneVoice(ctx, fd), 201);
});
