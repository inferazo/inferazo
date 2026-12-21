import { voiceTurn } from "@/lib/server/bot-dm";
import { assertId } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/**
 * Multipart "file" (+ "callId" during a call): one spoken turn. It is transcribed and posted as my message; returns
 * { text, message, runs }.
 */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  const fd = await req.formData().catch(() => {
    throw new HttpError(400, "Bad form");
  });
  const callId = fd.get("callId");
  if (typeof callId === "string" && callId) assertId(callId);
  return json(await voiceTurn(ctx, id, fd.get("file"), typeof callId === "string" ? callId : null), 201);
});
