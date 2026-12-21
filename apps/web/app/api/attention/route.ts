import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { attention, clearAttention } from "@/lib/server/personal";

export const dynamic = "force-dynamic";

/** Needs attention: approvals, secure forms, failed runs, mentions and marked-unread messages, across all bots. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const out = await attention(ctx);
  return json(new URL(req.url).searchParams.get("count") === "1" ? { count: out.count } : out);
});

/** Mark all as seen (approvals and forms stay until they are dealt with). */
export const POST = handle(async (req) => json(await clearAttention(await requireTenant(req))));
