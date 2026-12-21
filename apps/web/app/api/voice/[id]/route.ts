import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { deleteClip, getClip, publicClip } from "@/lib/server/voice";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const GET = handle(async (req, { params }: P) =>
  json({ clip: publicClip(await getClip(await requireTenant(req), (await params).id)) }),
);

export const DELETE = handle(async (req, { params }: P) => {
  await deleteClip(await requireTenant(req), (await params).id);
  return json({ ok: true });
});
