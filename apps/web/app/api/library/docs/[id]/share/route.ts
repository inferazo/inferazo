import { requireTenant } from "@/lib/server/context";
import { shareDoc } from "@/lib/server/docs";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** { visibility?: "private" | "workspace", workspaceCanEdit?: boolean } (author or admin). */
export const PUT = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  return json({ doc: await shareDoc(ctx, (await params).id, await req.json()) });
});
