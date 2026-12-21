import { requireTenant } from "@/lib/server/context";
import { serveStored } from "@/lib/server/create/serve";
import { assetFile } from "@/lib/server/create/service";
import { handle } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const a = await assetFile(ctx, (await params).id);
  return serveStored(req, ctx.tenantId, a.storageKey, a.mime, a.name);
});
