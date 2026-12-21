import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { deleteItem, readBackupNote } from "@/lib/server/vault";

export const dynamic = "force-dynamic";

/** Open one of your own backup notes (logged without its text). */
export const GET = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req);
  return json(await readBackupNote(ctx, (await params).id));
});

export const DELETE = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req);
  return json(await deleteItem(ctx, (await params).id));
});
