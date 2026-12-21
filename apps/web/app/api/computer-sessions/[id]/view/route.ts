import { sessionView } from "@/lib/server/computer-sessions";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** A view-only screen link for anyone in the workspace (take-over goes through take-over). */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  await readJson(req).catch(() => ({}));
  return json(await sessionView(ctx, (await params).id, false));
});
