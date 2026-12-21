import { requireTenant } from "@/lib/server/context";
import { deleteFile } from "@/lib/server/docs";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const DELETE = handle(async (req, { params }: P) => {
  await deleteFile(await requireTenant(req), (await params).id);
  return json({ ok: true });
});
