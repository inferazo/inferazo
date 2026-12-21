import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { search } from "@/lib/server/personal";

export const dynamic = "force-dynamic";

/** Search the bots I can use and the messages I can open. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await search(ctx, new URL(req.url).searchParams.get("q")));
});
