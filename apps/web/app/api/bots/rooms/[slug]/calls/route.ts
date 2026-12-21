import { roomCalls } from "@/lib/server/bot-dm";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** The voice calls in a direct conversation (title, length, rating), for its call cards. */
export const GET = handle(async (req, { params }: { params: Promise<{ slug: string }> }) => {
  const ctx = await requireTenant(req);
  const { slug } = await params;
  return json({ calls: await roomCalls(ctx, slug) });
});
