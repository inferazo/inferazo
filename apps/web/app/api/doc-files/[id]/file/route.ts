import { requireTenant } from "@/lib/server/context";
import { readFile } from "@/lib/server/docs";
import { handle } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** The file itself (always a download: office files are never shown inline). */
export const GET = handle(async (req, { params }: P) => {
  const f = await readFile(await requireTenant(req), (await params).id);
  return new Response(new Uint8Array(f.bytes), {
    headers: {
      "content-type": f.mime,
      "content-disposition": `attachment; filename="${f.filename.replace(/"/g, "")}"`,
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    },
  });
});
