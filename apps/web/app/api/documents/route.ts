import { documents, withTenant } from "@inferazo/db";
import { desc, eq } from "drizzle-orm";
import { requireTenant } from "@/lib/server/context";
import { ingestUpload } from "@/lib/server/documents";
import { HttpError, handle, json } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx.select().from(documents).where(eq(documents.tenantId, ctx.tenantId)).orderBy(desc(documents.createdAt)),
  );
  return json({ documents: rows.map(({ storageKey: _k, ...d }) => d) });
});

export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const form = await req.formData().catch(() => {
    throw new HttpError(400, "Send the file as multipart form data");
  });
  const file = form.get("file");
  if (!(file instanceof File)) throw new HttpError(400, "No file in the upload");
  const { storageKey: _k, ...doc } = await ingestUpload(ctx, file);
  return json({ document: doc }, 201);
});
