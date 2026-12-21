import { discard, getTask } from "@/lib/server/coding/service";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

type P = { params: Promise<{ id: string }> };

export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  return json(await getTask(ctx, (await params).id));
});

/** Discard: nothing is pushed and the work tree is deleted. */
export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  await discard(ctx, (await params).id);
  return json({ ok: true });
});
