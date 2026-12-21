import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { changeTask, removeTask } from "@/lib/server/tasks";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** Change or move a card: any field, `owner` and `index` (its place in the column, 0 = top). */
export const PATCH = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  return json({ task: await changeTask(ctx, (await params).id, await readJson(req)) });
});

export const DELETE = handle(async (req, { params }: P) => {
  await removeTask(await requireTenant(req), (await params).id);
  return json({ ok: true });
});
