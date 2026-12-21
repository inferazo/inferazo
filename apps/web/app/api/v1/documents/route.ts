import { documents, withTenant } from "@inferazo/db";
import { desc, eq } from "drizzle-orm";
import { ingestUpload } from "@/lib/server/documents";
import { HttpError } from "@/lib/server/http";
import { apiAuth, apiHandle } from "@/lib/server/public-api";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const pub = ({ storageKey: _k, ...d }: typeof documents.$inferSelect) => d;

export const GET = apiHandle(async (req) => {
  const ctx = await apiAuth(req, "documents");
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx.select().from(documents).where(eq(documents.tenantId, ctx.tenantId)).orderBy(desc(documents.createdAt)),
  );
  return Response.json({ documents: rows.map(pub) });
});

/** Upload a PDF, DOCX or image (multipart field "file", up to 25 MB); it is parsed and indexed before the answer. */
export const POST = apiHandle(async (req) => {
  const ctx = await apiAuth(req, "documents");
  const form = await req.formData().catch(() => {
    throw new HttpError(400, "Send the file as multipart form data (field: file)");
  });
  const file = form.get("file");
  if (!(file instanceof File)) throw new HttpError(400, "No file in the upload");
  return Response.json({ document: pub(await ingestUpload(ctx, file)) }, { status: 201 });
});
