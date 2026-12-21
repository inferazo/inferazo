import { addLink } from "@/lib/server/chat";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** Map a Teams or Slack channel to a room. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  return json({ link: await addLink(ctx, id, await readJson(req)) }, 201);
});
