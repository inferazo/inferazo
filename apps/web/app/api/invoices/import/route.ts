import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { importFromConnector } from "@/lib/server/invoices";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** {connectorId, limit?, folder?}: read new invoice attachments or files through the gateway as you. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ connectorId?: string; limit?: number; folder?: string }>(req);
  if (!b.connectorId) throw new HttpError(400, "Pick a mailbox or folder");
  return json(
    await importFromConnector(ctx, b.connectorId, {
      limit: b.limit,
      folder: typeof b.folder === "string" ? b.folder : undefined,
    }),
  );
});
