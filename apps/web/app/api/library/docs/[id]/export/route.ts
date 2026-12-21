import { requireTenant } from "@/lib/server/context";
import { exportDoc, saveExport } from "@/lib/server/docs";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** Download the doc as ?format=docx|pdf|md in the workspace's look. */
export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const f = await exportDoc(ctx, (await params).id, new URL(req.url).searchParams.get("format") ?? "");
  return new Response(new Uint8Array(f.bytes), {
    headers: {
      "content-type": f.mime,
      "content-disposition": `attachment; filename="${f.filename.replace(/"/g, "")}"`,
      "cache-control": "no-store",
    },
  });
});

/** Keep the export in the Library as a file: { format }. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const b = await req.json().catch(() => ({}));
  return json({ file: await saveExport(ctx, (await params).id, String(b.format ?? "")) }, 201);
});
