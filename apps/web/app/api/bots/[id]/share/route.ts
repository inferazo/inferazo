import { shareAnswer } from "@/lib/server/bot-dm";
import { assertId } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** { messageId, room } — post one of the bot's answers from my conversation into a chat room I can see. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  const b = await readJson<{ messageId?: unknown; room?: unknown }>(req);
  return json(await shareAnswer(ctx, id, b.messageId, b.room), 201);
});
