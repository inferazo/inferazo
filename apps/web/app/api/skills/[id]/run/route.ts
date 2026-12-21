import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { runSkill } from "@/lib/server/skills";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** {inputs, botId?}: the bot follows the skill on its computer (a computer session). Admins only. */
export const POST = handle(async (req, { params }: P) => {
  const b = await readJson<{ inputs?: unknown; botId?: unknown }>(req).catch(() => ({}));
  return json(await runSkill(await requireTenant(req), (await params).id, b), 201);
});
