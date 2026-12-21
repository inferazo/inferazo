import { handle, json } from "@/lib/server/http";
import { linkPage, publicDoc } from "@/lib/server/live-pages";
import { isUnlocked } from "@/lib/server/page-links";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ token: string }> };

/** A shared live page's blocks, for a visitor: what to draw, never the queries or connector arguments. */
export const GET = handle(async (req, { params }: P) => {
  const { token } = await params;
  const lp = await linkPage(token, isUnlocked(token, req.headers.get("cookie")));
  return json({ title: lp.page.title, blocks: publicDoc(lp.doc, "link", false) });
});
