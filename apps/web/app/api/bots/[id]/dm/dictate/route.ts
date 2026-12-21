import { dictate } from "@/lib/server/bot-dm";
import { assertId } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** Multipart "file": a short recording. Returns { text } for the message box; the audio is not kept. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  const fd = await req.formData().catch(() => {
    throw new HttpError(400, "Bad form");
  });
  return json(await dictate(ctx, id, fd.get("file")));
});
