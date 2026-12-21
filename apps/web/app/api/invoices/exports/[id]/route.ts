import { requireTenant } from "@/lib/server/context";
import { handle } from "@/lib/server/http";
import { exportFile } from "@/lib/server/invoices";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const f = await exportFile(ctx, (await params).id);
  return new Response(new Uint8Array(f.data), {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${f.filename}"`,
      "cache-control": "no-store",
    },
  });
});
