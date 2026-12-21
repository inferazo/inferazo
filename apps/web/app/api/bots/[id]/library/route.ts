import { botLibrary } from "@/lib/server/bot-dm";
import { assertId } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** What this bot made or used that this person may see: pages, media, links and files, newest first. */
export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  return json({ items: await botLibrary(ctx, id) });
});
