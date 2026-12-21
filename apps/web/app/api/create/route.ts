import { requireTenant } from "@/lib/server/context";
import { createOverview, startCreation } from "@/lib/server/create/service";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Templates, brand, limits, where it runs, and the workspace's creations. */
export const GET = handle(async (req) => json(await createOverview(await requireTenant(req))));

/** {template, request, size?, style?, platform?, captions?, narration?, voice?, sound?, inputs?: [{source, id}]} */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await startCreation(ctx, await readJson(req)), 202);
});
