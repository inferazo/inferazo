import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { startUpload } from "@/lib/server/uploads";

export const dynamic = "force-dynamic";

/** Start a chunked upload: {kind, filename, mime, size, meta}. Answers the session (part size, parts to send). */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const i = await readJson<Record<string, unknown>>(req);
  return json({ upload: await startUpload(ctx, i) }, 201);
});
