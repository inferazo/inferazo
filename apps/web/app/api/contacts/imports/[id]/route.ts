import { decideImport } from "@/lib/server/contacts";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** An admin decides a waiting import: { decision: "approve" | "reject", skip?: string[] (addresses to leave out) }. */
export const POST = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  return json(await decideImport(ctx, (await params).id, await readJson(req)));
});
