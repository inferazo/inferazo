import { addIdentity } from "@/lib/server/chat";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** An admin links a chat app account (Slack, Teams, GitHub id) to a workspace member. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  return json({ person: await addIdentity(ctx, id, await readJson(req)) }, 201);
});
