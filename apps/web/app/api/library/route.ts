import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { listLibrary } from "@/lib/server/library";

export const dynamic = "force-dynamic";

/** Everything made in the workspace, newest first: ?type=image|video|audio|scribe&person=<user id>&q=<search>. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const u = new URL(req.url).searchParams;
  return json(await listLibrary(ctx, { type: u.get("type"), person: u.get("person"), q: u.get("q") }));
});
