import { handle } from "@/lib/server/http";
import { isUnlocked } from "@/lib/server/page-links";
import { frameResponse, openLink } from "@/lib/server/pages";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ token: string }> };

/** A shared built page's document, for the sandboxed iframe on /s/<token>. */
export const GET = handle(async (req, { params }: P) => {
  const { token } = await params;
  const r = await openLink(token, { unlocked: isUnlocked(token, req.headers.get("cookie")) });
  if (r.state !== "ok" || r.page.kind !== "app") return new Response("Not found", { status: 404 });
  return frameResponse(r.version.content, r.version.data);
});
