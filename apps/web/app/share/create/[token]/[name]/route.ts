import { serveStored } from "@/lib/server/create/serve";
import { sharedFile } from "@/lib/server/create/service";
import { handle, notFound } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ token: string; name: string }> };

/** A file of a shared creation: anyone with the link, read-only, only the version shown. */
export const GET = handle(async (req, { params }: P) => {
  const p = await params;
  const f = await sharedFile(p.token, p.name);
  if (!f) throw notFound();
  const download = new URL(req.url).searchParams.get("download") === "1";
  return serveStored(req, f.tenantId, f.key, f.mime, f.name, { download });
});
