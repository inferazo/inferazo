import { withTenant } from "@inferazo/db";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { db } from "@/lib/server/services";
import { abortUpload, ownUpload, publicUpload } from "@/lib/server/uploads";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** The session, with the parts already received (a browser resumes by sending the others). */
export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  const u = await withTenant(db(), ctx.tenantId, (tx) => ownUpload(tx, ctx, id));
  return json({ upload: publicUpload(u) });
});

/** Cancel the upload and delete its parts. */
export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  await abortUpload(ctx, id);
  return json({ ok: true });
});
