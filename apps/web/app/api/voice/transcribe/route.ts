import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json } from "@/lib/server/http";
import { transcribeUpload } from "@/lib/server/speech-to-text";

export const dynamic = "force-dynamic";

/** Multipart with "file": an audio recording. Returns {text, durationS, model}; the audio is not kept. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const fd = await req.formData().catch(() => {
    throw new HttpError(400, "Bad form");
  });
  return json(await transcribeUpload(ctx, fd.get("file")));
});
