import { stopTask } from "@/lib/server/codespace/agent";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

type P = { params: Promise<{ id: string }> };

/** Stop the agent (its whole process group in the sandbox). */
export const POST = handle(async (req, { params }: P) =>
  json(await stopTask(await requireTenant(req), (await params).id)),
);
