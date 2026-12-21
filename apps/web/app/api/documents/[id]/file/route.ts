import { requireTenant } from "@/lib/server/context";
import { getDocument } from "@/lib/server/documents";
import { handle } from "@/lib/server/http";
import { files } from "@/lib/server/services";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const d = await getDocument(ctx, (await params).id);
  const data = await files().get(ctx.tenantId, d.storageKey);
  return new Response(new Uint8Array(data), {
    headers: {
      "content-type": "application/octet-stream",
      "content-disposition": `attachment; filename="${d.filename.replace(/"/g, "")}"`,
      "cache-control": "no-store",
    },
  });
});
