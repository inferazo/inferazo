import { decideChanges, listChanges } from "@/lib/server/codespace/service";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

type P = { params: Promise<{ id: string }> };

/** Every file that differs from the branch tip, with its diff. */
export const GET = handle(async (req, { params }: P) =>
  json(await listChanges(await requireTenant(req), (await params).id)),
);

/** {action: accept | revert, paths: [...]} */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  return json(await decideChanges(ctx, (await params).id, await readJson<Record<string, unknown>>(req)));
});
