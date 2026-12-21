import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json } from "@/lib/server/http";
import { memoryOwnerFor } from "@/lib/server/memory-api";
import { IMPORT_MAX_CHARS, proposeImport } from "@/lib/server/memory-import";

export const dynamic = "force-dynamic";

/**
 * Read another assistant's memory export and propose items (nothing is saved). JSON {text} for pasted text, or a form
 * with file (.txt, .md, .json). The export is not stored.
 */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const { owner } = await memoryOwnerFor(ctx, new URL(req.url).searchParams.get("bot"));
  let text = "";
  let filename = "";
  if ((req.headers.get("content-type") ?? "").startsWith("multipart/form-data")) {
    const file = (await req.formData()).get("file");
    if (!(file instanceof File)) throw new HttpError(400, "Choose the export file");
    if (file.size > IMPORT_MAX_CHARS * 4) throw new HttpError(413, "The file is too large (at most 240 kB)");
    text = await file.text();
    filename = file.name;
  } else {
    const b = (await req.json().catch(() => ({}))) as { text?: unknown };
    text = typeof b.text === "string" ? b.text.slice(0, IMPORT_MAX_CHARS * 2) : "";
  }
  return json(await proposeImport(ctx, owner, text, filename));
});
