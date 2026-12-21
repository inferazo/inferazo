import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { deleteSkill, getSkill, updateSkill } from "@/lib/server/skills";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const GET = handle(async (req, { params }: P) =>
  json(await getSkill(await requireTenant(req), (await params).id)),
);

/** {skillMd?, botId?}: edit. Changing the steps, sites or check of a playbook makes it a draft until checked. */
export const PUT = handle(async (req, { params }: P) => {
  const b = await readJson<{ skillMd?: unknown; botId?: unknown }>(req);
  return json(await updateSkill(await requireTenant(req), (await params).id, b));
});

export const DELETE = handle(async (req, { params }: P) =>
  json(await deleteSkill(await requireTenant(req), (await params).id)),
);
