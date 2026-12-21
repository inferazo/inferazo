import { deleteLibraryFile, libraryFileBlob } from "@/lib/server/computer-files";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** A Library file, streamed from disk as it is sent (multi-GB files never sit in memory). Always a download. */
export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { row, blob } = await libraryFileBlob(ctx, (await params).id);
  const ascii = row.name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return new Response(blob.stream(), {
    headers: {
      "content-type": row.mime,
      "content-length": String(row.bytes),
      "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(row.name)}`,
      "cache-control": "private, no-store",
      "content-security-policy": "default-src 'none'; sandbox",
      "x-content-type-options": "nosniff",
    },
  });
});

export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  await deleteLibraryFile(ctx, (await params).id);
  return json({ ok: true });
});
