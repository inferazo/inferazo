import { handle, json } from "@/lib/server/http";
import { blockRunStatus, linkRunner } from "@/lib/server/live-pages";
import { isUnlocked } from "@/lib/server/page-links";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ token: string; runId: string }> };

/** The result of a run this visitor started through the link. */
export const GET = handle(async (req, { params }: P) => {
  const { token, runId } = await params;
  const lp = await linkRunner(token, req.headers, isUnlocked(token, req.headers.get("cookie")));
  return json(await blockRunStatus(lp.runner, lp.page, runId));
});
