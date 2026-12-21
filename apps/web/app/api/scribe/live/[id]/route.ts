import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { discardLive, getLive } from "@/lib/server/scribe-live";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** Which pieces arrived (the browser resends the rest after a dropped connection) and the live transcript so far. */
export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  return json({ session: await getLive(ctx, (await params).id) });
});

/** Throw the recording away. */
export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  await discardLive(ctx, (await params).id);
  return json({ ok: true });
});
