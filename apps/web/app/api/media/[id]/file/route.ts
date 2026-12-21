import { requireTenant } from "@/lib/server/context";
import { HttpError, handle } from "@/lib/server/http";
import { getItem } from "@/lib/server/media";
import { mediaResponse } from "@/lib/server/media-response";
import { files } from "@/lib/server/services";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

const EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "video/webm": "webm",
};

export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const r = await getItem(ctx, (await params).id);
  if (r.status !== "ready" || !r.storageKey) throw new HttpError(409, "Not ready yet");
  const data = await files().get(ctx.tenantId, r.storageKey);
  const mime = r.mime && EXT[r.mime] ? r.mime : "application/octet-stream";
  const download = new URL(req.url).searchParams.get("download") === "1";
  return mediaResponse(req, new Uint8Array(data), {
    "content-type": mime,
    "content-disposition": `${download ? "attachment" : "inline"}; filename="${r.kind}-${r.id.slice(0, 8)}.${EXT[r.mime ?? ""] ?? "bin"}"`,
    "cache-control": "private, no-store",
    "content-security-policy": "default-src 'none'; sandbox",
  });
});
