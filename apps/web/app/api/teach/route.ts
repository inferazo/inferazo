import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { startTeach } from "@/lib/server/skills";

export const dynamic = "force-dynamic";

/**
 * Teach a task: {botId?, startUrl?, title?}. Starts the workspace computer with the person in control and records
 * what they do. Answers {id, url} (the interactive screen link). Admins only.
 */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ botId?: unknown; startUrl?: unknown; title?: unknown }>(req);
  return json(await startTeach(ctx, b), 201);
});
