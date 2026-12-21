import { openChatLink } from "@/lib/server/chat";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string; code: string }> };

/** The signed-in member opens their "link your account" address: the 6-digit number to send to the bot. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id, code } = await params;
  return json(await openChatLink(ctx, id, code));
});
