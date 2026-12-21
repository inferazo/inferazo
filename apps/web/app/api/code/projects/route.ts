import { createFromTemplate, listProjects } from "@/lib/server/codespace/service";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => json({ projects: await listProjects(await requireTenant(req)) }));

/** New project from a template: {template: static | react-vite | nextjs | fastapi, name?}. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await createFromTemplate(ctx, await readJson<Record<string, unknown>>(req)), 201);
});
