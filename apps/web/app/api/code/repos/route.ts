import { addRepo, listRepos } from "@/lib/server/coding/service";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Members see which repositories exist (to pick one for a task); tokens are never returned. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json({ repos: await listRepos(ctx) });
});

export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  return json({ repo: await addRepo(ctx, await readJson<Record<string, unknown>>(req)) }, 201);
});
