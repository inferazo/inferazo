import { requireTenant } from "@/lib/server/context";
import { decideSuggestion } from "@/lib/server/docs";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string; sid: string }> };

/** { accept: number[] } the change ids to apply; [] rejects them all. */
export const POST = handle(async (req, { params }: P) => {
  const p = await params;
  return json(await decideSuggestion(await requireTenant(req), p.id, p.sid, await req.json()));
});
