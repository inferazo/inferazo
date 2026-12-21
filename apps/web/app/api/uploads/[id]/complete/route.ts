import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { completeUpload } from "@/lib/server/uploads";

export const dynamic = "force-dynamic";
export const maxDuration = 300;
type P = { params: Promise<{ id: string }> };

/** Every part is in: join them and make the result (for "scribe", a note queued for transcription). */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  return json(await completeUpload(ctx, id), 201);
});
