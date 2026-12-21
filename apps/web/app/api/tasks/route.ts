import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { addTask, board } from "@/lib/server/tasks";

export const dynamic = "force-dynamic";

/** The workspace's task board: every card, plus the people and bots a card can be given to. */
export const GET = handle(async (req) => json(await board(await requireTenant(req))));

/**
 * A new card: { title, notes?, status?, dueOn?, owner?: { type: "person" | "bot", id }, links?, contactEmail? }.
 * A card given to a bot is started at once.
 */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json({ task: await addTask(ctx, await readJson(req)) }, 201);
});
