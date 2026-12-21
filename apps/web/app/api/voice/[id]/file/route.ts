import { requireTenant } from "@/lib/server/context";
import { HttpError, handle } from "@/lib/server/http";
import { mediaResponse } from "@/lib/server/media-response";
import { files } from "@/lib/server/services";
import { getClip } from "@/lib/server/voice";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const r = await getClip(ctx, (await params).id);
  if (r.status !== "ready" || !r.storageKey) throw new HttpError(409, "Not ready yet");
  const data = await files().get(ctx.tenantId, r.storageKey);
  const wav = r.format === "wav";
  const download = new URL(req.url).searchParams.get("download") === "1";
  const name = r.title.replace(/[^\w .-]+/g, "_").slice(0, 60) || "speech";
  return mediaResponse(req, new Uint8Array(data), {
    "content-type": wav ? "audio/wav" : "audio/mpeg",
    "content-disposition": `${download ? "attachment" : "inline"}; filename="${name}.${wav ? "wav" : "mp3"}"`,
    "cache-control": "private, no-store",
  });
});
