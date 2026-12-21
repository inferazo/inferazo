import { startTask } from "@/lib/server/codespace/agent";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

type P = { params: Promise<{ id: string }> };

/** A request to the agent: {prompt}. Runs in the background; follow it on /stream. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ prompt?: string }>(req);
  return json(await startTask(ctx, (await params).id, b.prompt), 202);
});
