import { createPullRequest, prDraft } from "@/lib/server/codespace/service";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

type P = { params: Promise<{ id: string }> };

/** The pull request's title and body as the agent wrote them (the person edits them before creating). */
export const GET = handle(async (req, { params }: P) =>
  json(await prDraft(await requireTenant(req), (await params).id)),
);

/** Create it: {title, body}. Pushes the working inferazo/ branch (never the default branch, never forced) and opens the PR. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  return json(await createPullRequest(ctx, (await params).id, await readJson<Record<string, unknown>>(req)), 201);
});
