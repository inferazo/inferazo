import { undoLastTurn } from "@/lib/server/chat-undo";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/**
 * Undo the last exchange of one of my chats: the last question and its answer are removed, with the memories that
 * were proposed from that question. Returns the question so the person can ask it again (or retry another model).
 */
export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  return json(await undoLastTurn(ctx, (await params).id));
});
