import { fileInboxMail } from "@/lib/server/botmail";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string; mailId: string }> };

/** File one email (`folder`: done, archive, spam, a label; null puts it back in the inbox). */
export const PATCH = handle(async (req, { params }: P) => {
  const { id, mailId } = await params;
  const b = await readJson<{ folder?: unknown }>(req);
  return json(await fileInboxMail(await requireTenant(req), id, mailId, b.folder ?? null));
});
