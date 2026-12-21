import { requireTenant } from "@/lib/server/context";
import { createFileWithAi, listFiles } from "@/lib/server/docs";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Files made in the workspace (Word, Excel, PowerPoint, PDF, Markdown), newest first. */
export const GET = handle(async (req) => {
  const rows = await listFiles(await requireTenant(req));
  return json({
    files: rows.map((f) => ({
      id: f.id,
      title: f.title,
      format: f.format,
      filename: f.filename,
      sizeBytes: f.sizeBytes,
      createdByLabel: f.createdByLabel,
      createdAt: f.createdAt,
      url: `/api/doc-files/${f.id}/file`,
    })),
  });
});

/** Create with AI: { prompt, format } -> the model writes a spec, the file is made and kept in the Library. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json({ file: await createFileWithAi(ctx, await req.json()) }, 201);
});
