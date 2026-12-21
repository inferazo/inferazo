import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { updateSpace } from "@/lib/server/spaces";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** Rename, describe, archive or bring back a space (its managers and workspace admins). */
export const PATCH = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  return json(await updateSpace(ctx, (await params).id, await readJson(req)));
});
