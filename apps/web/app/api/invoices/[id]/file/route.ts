import { requireTenant } from "@/lib/server/context";
import { handle } from "@/lib/server/http";
import { invoiceFile } from "@/lib/server/invoices";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** The original file. Sent as a download (never rendered inline), so a crafted file can't run in the app. */
export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const f = await invoiceFile(ctx, (await params).id);
  return new Response(new Uint8Array(f.data), {
    headers: {
      "content-type": "application/octet-stream",
      "content-disposition": `attachment; filename="${f.filename.replace(/"/g, "")}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
});
