import { startCall } from "@/lib/server/bot-dm";
import { assertId } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** Start a voice call in my conversation with this bot; returns { call } (its turns are grouped under call.id). */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  return json(await startCall(ctx, id), 201);
});
