import { requireTenant } from "@/lib/server/context";
import { serveStored } from "@/lib/server/create/serve";
import { creationFile } from "@/lib/server/create/service";
import { handle } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string; n: string; name: string }> };

export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const p = await params;
  const f = await creationFile(ctx, p.id, Math.floor(Number(p.n)), p.name);
  const download = new URL(req.url).searchParams.get("download") === "1";
  return serveStored(req, ctx.tenantId, f.key, f.mime, f.name, { download });
});
