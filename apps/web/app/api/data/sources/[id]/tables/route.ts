import { requireTenant } from "@/lib/server/context";
import { refreshTables } from "@/lib/server/data";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Read the source's tables and columns again. */
export const POST = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req);
  return json({ source: await refreshTables(ctx, (await params).id) });
});
