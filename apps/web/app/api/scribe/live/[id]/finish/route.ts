import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { finishLive } from "@/lib/server/scribe-live";

export const dynamic = "force-dynamic";
export const maxDuration = 300;
type P = { params: Promise<{ id: string }> };

/**
 * Stop: join the pieces into the note's audio and write the note as usual. Body: { count } = how many pieces the
 * browser made; if some have not arrived the answer is 409 with `missing` (resend them, then finish again). Without
 * count (the tab was lost) the note is written from what arrived.
 */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const body = await req.json().catch(() => ({}));
  const r = await finishLive(ctx, (await params).id, body);
  if ("missing" in r) return json({ error: "Some of the recording has not arrived yet", code: "missing", ...r }, 409);
  return json(r, 201);
});
