import { handle, json, readJson } from "@/lib/server/http";
import { linkRunner, runBlock } from "@/lib/server/live-pages";
import { isUnlocked } from "@/lib/server/page-links";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
type P = { params: Promise<{ token: string; blockId: string }> };

/** A link visitor runs a block: only one its owner let run as them (runAsOwner), within the link's limits. */
export const POST = handle(async (req, { params }: P) => {
  const { token, blockId } = await params;
  const lp = await linkRunner(token, req.headers, isUnlocked(token, req.headers.get("cookie")));
  const body = await readJson<{ values?: unknown }>(req).catch(() => ({}));
  return json(await runBlock(lp.runner, lp.page, lp.doc, blockId, body));
});
