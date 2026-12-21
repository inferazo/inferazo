import { requireTenant } from "@/lib/server/context";
import { changeCreation } from "@/lib/server/create/service";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** {ask}: "change by asking"; a new version from the one shown. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ ask?: unknown }>(req);
  return json(await changeCreation(ctx, (await params).id, b.ask), 202);
});
