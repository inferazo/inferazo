import { closeWorkspace } from "@/lib/server/codespace/service";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

type P = { params: Promise<{ id: string }> };

/** Stop the project's sandbox (the files stay). */
export const POST = handle(async (req, { params }: P) => {
  await closeWorkspace(await requireTenant(req), (await params).id);
  return json({ ok: true });
});
