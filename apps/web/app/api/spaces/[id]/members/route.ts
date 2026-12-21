import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { addSpaceMember, spaceMembersOf } from "@/lib/server/spaces";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  return json(await spaceMembersOf(ctx, (await params).id));
});

export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  return json(await addSpaceMember(ctx, (await params).id, await readJson(req)), 201);
});
