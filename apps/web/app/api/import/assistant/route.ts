import { previewImport } from "@/lib/server/assistant-import";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * Preview an import from ChatGPT, Claude, Grok or Grok Bot (multipart: source, file?, instructions?, name?,
 * memories?). Read on this server; nothing is stored. See lib/server/assistant-import.ts.
 */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const form = await req.formData().catch(() => null);
  if (!form) throw new HttpError(400, "Send the export as a form upload");
  return json(await previewImport(ctx, form));
});
