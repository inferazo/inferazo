import { connectRepo } from "@/lib/server/codespace/service";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/**
 * Connect a GitHub/GitLab repository: {provider, token, acknowledged} (lists the repositories the token can push
 * to; pick one with POST /projects/:id/repos), or {provider, fullName, acknowledged} for a public repository,
 * read-only. The token is sealed for the new project and never returned.
 */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await connectRepo(ctx, await readJson<Record<string, unknown>>(req)), 201);
});
