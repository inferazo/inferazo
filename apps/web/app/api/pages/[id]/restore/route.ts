import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { restoreVersion } from "@/lib/server/pages";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ version?: number }>(req);
  return json({ version: await restoreVersion(ctx, (await params).id, Number(b.version)) }, 201);
});
