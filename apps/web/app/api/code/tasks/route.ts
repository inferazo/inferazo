import { createTask, listTasks } from "@/lib/server/coding/service";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Members see their own tasks; admins see everyone's. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json({ tasks: await listTasks(ctx) });
});

export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await createTask(ctx, await readJson<Record<string, unknown>>(req)), 201);
});
