import { getProject, openWorkspace } from "@/lib/server/codespace/service";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

type P = { params: Promise<{ id: string }> };

/** Start the project's sandbox (and its preview) if it is not running. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const id = (await params).id;
  await openWorkspace(ctx, id);
  return json((await getProject(ctx, id)).sandbox);
});
