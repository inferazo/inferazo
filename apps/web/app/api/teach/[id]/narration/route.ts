import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json } from "@/lib/server/http";
import { teachNarration } from "@/lib/server/skills";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** Multipart "file": the person explaining the task aloud. Transcribed, added to the narration, not kept. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const fd = await req.formData().catch(() => {
    throw new HttpError(400, "Bad form");
  });
  return json(await teachNarration(ctx, (await params).id, fd.get("file")));
});
