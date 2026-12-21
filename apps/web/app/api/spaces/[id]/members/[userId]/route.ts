import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { removeSpaceMember, setSpaceMemberRole } from "@/lib/server/spaces";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string; userId: string }> };

export const PATCH = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id, userId } = await params;
  return json(await setSpaceMemberRole(ctx, id, userId, await readJson(req)));
});

export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id, userId } = await params;
  return json(await removeSpaceMember(ctx, id, userId));
});
