import { commitImport } from "@/lib/server/assistant-import";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Import what the person picked in the preview (the same multipart fields, plus `pick`: JSON with the bot, memory,
 * chat and file keys and the space). See lib/server/assistant-import.ts.
 */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const form = await req.formData().catch(() => null);
  if (!form) throw new HttpError(400, "Send the export as a form upload");
  return json(await commitImport(ctx, form), 201);
});
