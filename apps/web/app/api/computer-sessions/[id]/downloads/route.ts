import { saveDownloadByPerson } from "@/lib/server/computer-files";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** Save to Library: stream one of the session's downloaded files into the workspace's Library (admins). */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ name?: unknown }>(req);
  return json({ saved: await saveDownloadByPerson(ctx, (await params).id, String(b.name ?? "")) });
});
