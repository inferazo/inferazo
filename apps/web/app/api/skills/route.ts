import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { listSkills, saveSkill } from "@/lib/server/skills";

export const dynamic = "force-dynamic";

/** Skills and site playbooks; ?botId= limits to that bot's and the workspace's. */
export const GET = handle(async (req) => {
  const botId = new URL(req.url).searchParams.get("botId");
  return json(await listSkills(await requireTenant(req), { botId }));
});

/** {skillMd, botId?, sessionId?}: save a skill (from a Teach a task draft, or written by an admin). Admins only. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ skillMd?: unknown; botId?: unknown; sessionId?: unknown }>(req);
  return json(await saveSkill(ctx, b), 201);
});
