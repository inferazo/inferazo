import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { blockRunStatus, memberRunner } from "@/lib/server/live-pages";
import { readablePage } from "@/lib/server/pages";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string; runId: string }> };

/** The result of a run I started from this page's button or form. */
export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id, runId } = await params;
  return json(await blockRunStatus(memberRunner(ctx), await readablePage(ctx, id), runId));
});
