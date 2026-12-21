import { assertId } from "@/lib/server/bots";
import { computerInfo } from "@/lib/server/computer-runtime";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/**
 * The bot's cloud computer for its settings: Awake / Asleep / Waking up, its home's size and cap, the snapshots kept,
 * limits, and whether this person may reset or update it now.
 */
export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  return json(await computerInfo(ctx, id));
});
