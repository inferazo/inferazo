import { pickRepo, repoChoices } from "@/lib/server/codespace/service";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

type P = { params: Promise<{ id: string }> };

export const GET = handle(async (req, { params }: P) =>
  json({ repos: await repoChoices(await requireTenant(req), (await params).id) }),
);

/** Pick the one repository this project works on: {fullName}. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ fullName?: string }>(req);
  return json(await pickRepo(ctx, (await params).id, b.fullName));
});
