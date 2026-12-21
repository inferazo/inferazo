import { linksOverview, makePairCode, setKill, unlinkByCloud } from "@/lib/server/cloud-desks/host";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Inferazo Cloud: the servers linked to this workspace for cloud desktops (docs/cloud-desktops.md). */
export const GET = handle(async (req) => json(await linksOverview(await requireTenant(req))));

/** {action: "code"} a pair code; {action: "stop_all"} the kill switch; {action: "resume"} switch it back. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ action?: string }>(req).catch(() => ({}) as { action?: string });
  if (b.action === "code") return json(await makePairCode(ctx), 201);
  if (b.action === "stop_all") return json(await setKill(ctx, true));
  if (b.action === "resume") return json(await setKill(ctx, false));
  throw new HttpError(400, "Unknown action");
});

/** ?link=<id>: unlink that server. */
export const DELETE = handle(async (req) => {
  const ctx = await requireTenant(req);
  const id = new URL(req.url).searchParams.get("link") ?? "";
  if (!id) throw new HttpError(400, "Which server?");
  return json(await unlinkByCloud(ctx, id));
});
