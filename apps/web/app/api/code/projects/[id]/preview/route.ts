import { getProject, restartPreview } from "@/lib/server/codespace/service";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

type P = { params: Promise<{ id: string }> };

/** Restart the preview's dev server (after changing its command). */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const id = (await params).id;
  await restartPreview(ctx, id);
  return json((await getProject(ctx, id)).sandbox);
});
