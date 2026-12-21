import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { reactTo } from "@/lib/server/personal";

export const dynamic = "force-dynamic";

/** { messageId, emoji } — my reaction on a message I can see (emoji null clears it). Only I see my reactions. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ messageId?: unknown; emoji?: unknown }>(req);
  return json(await reactTo(ctx, b?.messageId, b?.emoji ?? null));
});
