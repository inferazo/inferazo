import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json } from "@/lib/server/http";
import { ingestInvoice, listInvoices } from "@/lib/server/invoices";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await listInvoices(ctx));
});

/** Upload one invoice or receipt (PDF, picture or text file) as multipart field "file". */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const form = await req.formData().catch(() => {
    throw new HttpError(400, "Send the file as multipart form data");
  });
  const file = form.get("file");
  if (!(file instanceof File)) throw new HttpError(400, "No file in the upload");
  const r = await ingestInvoice(ctx, {
    filename: file.name,
    bytes: new Uint8Array(await file.arrayBuffer()),
    mime: file.type,
    source: "upload",
  });
  return json(r, 201);
});
