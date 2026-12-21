import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json } from "@/lib/server/http";
import { LIVE_PIECE_MAX, putPiece } from "@/lib/server/scribe-live";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
type P = { params: Promise<{ id: string; n: string }> };

/** One piece of the recording, as the raw request body. Sending a piece again is harmless. */
export const PUT = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id, n } = await params;
  if (!/^\d{1,5}$/.test(n)) throw new HttpError(400, "No such piece");
  if (Number(req.headers.get("content-length") ?? 0) > LIVE_PIECE_MAX) throw new HttpError(413, "Piece too big");
  return json(await putPiece(ctx, id, Number(n), new Uint8Array(await req.arrayBuffer())));
});
