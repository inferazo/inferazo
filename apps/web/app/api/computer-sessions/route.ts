import { listSessions, startSession } from "@/lib/server/computer-sessions";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Settings → Bot's computer: past and current sessions, the trial tasks, limits. */
export const GET = handle(async (req) => json(await listSessions(await requireTenant(req))));

/**
 * Start a task on the bot's own computer: {taskKey} (a demo-site task) or {task} (written), optional {botId},
 * optional {queue: true}. Admins only. 201 {id, status: "starting" | "queued", position}. Without queue, a busy bot
 * computer is 409 busy and a full server 409 computers_full; with it the task waits in line and starts by itself
 * (poll GET /api/computer-sessions/<id>: status "queued" until then).
 */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ taskKey?: unknown; task?: unknown; botId?: unknown; queue?: unknown }>(req);
  return json(await startSession(ctx, b), 201);
});
