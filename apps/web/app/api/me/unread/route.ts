import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { markUnread } from "@/lib/server/personal";

export const dynamic = "force-dynamic";

/** Mark a message unread (it shows in Needs attention until opened again), or read. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ messageId?: unknown; unread?: unknown }>(req);
  return json(await markUnread(ctx, b?.messageId, b?.unread));
});
