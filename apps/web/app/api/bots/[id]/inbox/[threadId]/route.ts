import { botInboxThread } from "@/lib/server/botmail";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string; threadId: string }> };

/** One conversation: what came in, what the bot sent, and replies waiting for a person. */
export const GET = handle(async (req, { params }: P) => {
  const { id, threadId } = await params;
  return json(await botInboxThread(await requireTenant(req), id, threadId));
});
