import { assertId } from "@/lib/server/bots";
import { setCheckins } from "@/lib/server/checkins";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** "Stop check-ins" (`{on: false}`) or turn a bot's first-week check-ins back on: their owner or an admin. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  const b = await readJson<{ on?: unknown }>(req);
  return json(await setCheckins(ctx, id, b.on));
});
