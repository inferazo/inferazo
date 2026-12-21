import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json } from "@/lib/server/http";
import { LIVE_PREVIEW_MAX, previewClip } from "@/lib/server/scribe-live";

export const dynamic = "force-dynamic";
export const maxDuration = 120;
type P = { params: Promise<{ id: string }> };

/**
 * A short clip for the live rough transcript (?n=<clip number>&seconds=<how long it lasts>), as the raw request body.
 * It is transcribed and dropped, never stored.
 */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const q = new URL(req.url).searchParams;
  if (Number(req.headers.get("content-length") ?? 0) > LIVE_PREVIEW_MAX) throw new HttpError(413, "Clip too big");
  return json(
    await previewClip(
      ctx,
      (await params).id,
      Number(q.get("n") ?? -1),
      Number(q.get("seconds") ?? 20),
      new Uint8Array(await req.arrayBuffer()),
    ),
  );
});
