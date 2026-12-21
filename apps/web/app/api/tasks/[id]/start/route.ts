import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { startTask } from "@/lib/server/tasks";

export const dynamic = "force-dynamic";

/** Have the bot that owns the card work on it now (a new run with the card as the instruction). */
export const POST = handle(async (req, { params }: { params: Promise<{ id: string }> }) =>
  json({ task: await startTask(await requireTenant(req), (await params).id) }, 202),
);
