import { mediaResponse } from "../media-response";
import { files } from "../services";

/** A stored creation file or upload, with byte ranges (video players need them) and a locked-down type. */
export async function serveStored(
  req: Request,
  tenantId: string,
  key: string,
  mime: string,
  filename: string,
  o: { download?: boolean; publicCache?: boolean } = {},
): Promise<Response> {
  const safeMime = /^(image\/(png|jpeg|webp|gif)|video\/(mp4|quicktime|webm)|audio\/[\w.+-]+|application\/pdf)$/.test(
    mime,
  )
    ? mime
    : "application/octet-stream";
  const data = await files().get(tenantId, key);
  return mediaResponse(req, new Uint8Array(data), {
    "content-type": safeMime,
    "content-disposition": `${o.download ? "attachment" : "inline"}; filename="${filename.replace(/[^\w.\- ]+/g, "_")}"`,
    "cache-control": o.publicCache ? "public, max-age=300" : "private, no-store",
    "content-security-policy": "default-src 'none'; sandbox",
    "x-content-type-options": "nosniff",
  });
}
